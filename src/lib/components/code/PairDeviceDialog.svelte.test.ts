import { describe, it, expect, vi, afterEach } from "vitest";
import { page as browserPage, userEvent } from "vitest/browser";
import { renderWithApp, unmountRendered } from "#lib/components/__tests__/renderWithApp.ts";
import PairDeviceDialog from "./PairDeviceDialog.svelte";
import { buildDockerCommand, buildEnrollCommand, GALOPIN_IMAGE } from "#lib/codeEnrollCommand.ts";
import { APP_VERSION } from "#lib/utils/appVersion.ts";
import { clearCodeDeviceList, refreshCodeDevices } from "#lib/stores/codeDeviceList.svelte.ts";
import { ENROLL_FLAGS } from "#lib/enrollFlags.ts";
import { FLAG_CONTROLS, exposedFlags } from "#lib/codeEnrollPolicy.ts";

/**
 * The enrollment dialog prints the command a person runs on their machine. Pinned here
 * (ADR 0180): it offers what to install and configure, and under Advanced the billing group,
 * Force Pystino models, workspace folders and hidden files, and nothing else; the untouched
 * dialog installs opencode and bills the default group; each control changes exactly its part
 * of the command; Advanced is collapsed by default yet never hides a choice from the preview.
 */
vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));

/** What `GET /api/v3/billing-accounts` answers; null: it fails. */
const accounts = vi.hoisted(() => ({
	list: [] as Array<{ id: string; isDefault: boolean }> | null,
	/** Set to keep the answer waiting. */
	wait: undefined as Promise<void> | undefined,
}));
vi.mock("#lib/utils/apiV3Pages.ts", () => ({
	apiV3All: async (path: string) => {
		await accounts.wait;
		if (path !== "/billing-accounts" || !accounts.list) throw new Error("unavailable");
		return accounts.list;
	},
}));

const listed = vi.hoisted(() => ({ devices: [] as Array<Record<string, unknown>> }));
/** What minting a pairing code answers: refused unless a test gives it codes. */
const codes = vi.hoisted(() => ({ next: [] as string[], asked: 0 }));

vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	listDevices: async () => ({ devices: listed.devices }),
	revokeDevice: async (id: string) => {
		listed.devices = listed.devices.filter((device) => device.id !== id);
	},
	mintPairingCode: async () => {
		codes.asked += 1;
		const code = codes.next.shift();
		if (!code) throw new Error("no code");
		return { code, expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() };
	},
}));

const ISSUER = "https://issuer.example/realms/r";
const GATEWAY = "https://gw.example";
const ORIGIN = "https://chat.example";

afterEach(async () => {
	listed.devices = [];
	Object.assign(accounts, { list: [], wait: undefined });
	Object.assign(codes, { next: [], asked: 0 });
	await unmountRendered();
	clearCodeDeviceList();
	vi.useRealTimers();
});

function mount(data: Record<string, unknown> = {}, onpaired: (device: unknown) => void = () => {}) {
	return renderWithApp(
		PairDeviceDialog,
		{ onclose: () => {}, onpaired },
		{
			page: { data: { codeOidcIssuerUrl: ISSUER, codeGatewayOrigin: GATEWAY, ...data } },
			publicConfig: { PUBLIC_ORIGIN: ORIGIN },
		}
	);
}

type Screen = Awaited<ReturnType<typeof mount>>;

function command(screen: Screen): string {
	return screen.getByTestId("galopin-enroll-command").element().textContent?.trim() ?? "";
}

/** The command an untouched dialog prints: the computer's own agents and the default group. */
const PLAIN = buildEnrollCommand({
	origin: ORIGIN,
	issuer: ISSUER,
	gatewayOrigin: GATEWAY,
	engine: "auto",
});

/** Advanced's own toggle (other text mentions "Advanced" too). */
function toggleAdvanced(screen: Screen) {
	(screen.getByTestId("enroll-advanced").element().querySelector("summary") as HTMLElement).click();
}

async function openAdvanced(screen: Screen) {
	const details = screen.getByTestId("enroll-advanced");
	if (!(details.element() as HTMLDetailsElement).open) {
		toggleAdvanced(screen);
	}
	await expect.element(screen.getByTestId("enroll-file-deny")).toBeVisible();
}

/** The part of the command after `--cerea '<origin>'`, up to the run step,
 * read as one line (the command prints one flag per line). */
function policyPart(screen: Screen): string {
	const text = command(screen)
		.replace(/ \\\n\s*/g, " ")
		.replace(/ &&\n/g, " && ");
	const after = text.split(`--cerea '${ORIGIN}'`)[1] ?? "";
	return after.split(" && ")[0].trim();
}

describe("PairDeviceDialog", () => {
	it("offers the upgrade line only while a paired computer reports an older galopin", async () => {
		await browserPage.viewport(1200, 1000);
		const device = (id: string, agentVersion: string) => ({
			id,
			name: `box-${id}`,
			status: "paired",
			backends: [],
			policy: {},
			credentialState: "ok",
			online: true,
			createdAt: new Date(),
			agentVersion,
		});
		listed.devices = [device("a", APP_VERSION)];
		const current = await mount();
		await expect.element(current.getByText("Pair a computer")).toBeVisible();
		await new Promise((r) => setTimeout(r, 300));
		expect(current.getByTestId("pair-upgrade").elements()).toHaveLength(0);
		await unmountRendered();

		// a container is upgraded by pulling its image: no installer line for it
		listed.devices = [{ ...device("c", "0.1.0"), agentContainer: true }];
		const boxed = await mount();
		await expect.element(boxed.getByText("Pair a computer")).toBeVisible();
		await new Promise((r) => setTimeout(r, 300));
		expect(boxed.getByTestId("pair-upgrade").elements()).toHaveLength(0);
		await unmountRendered();

		listed.devices = [device("b", "0.1.0")];
		const old = await mount();
		await expect.element(old.getByTestId("pair-upgrade")).toBeVisible();
		expect(old.getByTestId("galopin-upgrade-command").element().textContent?.trim()).toBe(
			`curl -fsSL '${ORIGIN}/galopin/install.sh' | sh -s -- --upgrade`
		);
		expect(old.getByTestId("pair-upgrade").element().textContent).toContain("box-b");
	});

	it("prints the short command, with the long one behind Using an older galopin?", async () => {
		await browserPage.viewport(1200, 1000);
		const screen = await mount({ codeOidcClientId: "machine-client" });
		await expect.element(screen.getByText("Pair a computer")).toBeVisible();
		const short = command(screen);
		expect(short).toContain(`--cerea '${ORIGIN}'`);
		expect(short).not.toMatch(/--issuer|--gateway|--client-id/);
		const details = screen.getByTestId("pair-older-galopin").element() as HTMLDetailsElement;
		expect(details.open).toBe(false);
		const long =
			screen.getByTestId("galopin-enroll-command-explicit").element().textContent?.trim() ?? "";
		expect(long).toContain(`--issuer '${ISSUER}'`);
		expect(long).toContain(`--gateway '${GATEWAY}'`);
		expect(long).toContain("--client-id 'machine-client'");
		expect(long).toContain("--default-group");
	});

	it("opens on Automatic and billing the default group, and prints exactly that", async () => {
		await browserPage.viewport(1200, 1000);
		const screen = await mount();
		await expect.element(screen.getByText("Pair a computer")).toBeVisible();
		expect(command(screen)).toBe(PLAIN);
		expect(command(screen)).toContain("install.sh' | sh -s -- --engine auto &&\n");
		expect(policyPart(screen)).toBe("--engine auto --default-group");
		await expect.element(screen.getByTestId("enroll-install")).toHaveValue("auto");
	});

	it("says what pairing turns on, and how to turn one off", async () => {
		const screen = await mount();
		await expect
			.element(screen.getByTestId("pair-allows"))
			.toMatchTextContent(/terminals.*galopin policy set.*own opencode setup is always loaded/);
	});

	it("says a project's own setup is loaded for opencode alone", async () => {
		const screen = await mount();
		const allows = screen.getByTestId("pair-allows");
		await expect.element(allows).toMatchTextContent(/opencode setup is always loaded/);
		for (const engine of ["vibe", "goose"]) {
			await screen.getByTestId("enroll-install").selectOptions(engine);
			expect(allows.element().textContent, engine).not.toContain("opencode setup");
		}
	});

	it("offers no command to copy while the billing groups are being read", async () => {
		let answer = () => {};
		accounts.wait = new Promise<void>((resolve) => (answer = resolve));
		accounts.list = [{ id: "only", isDefault: true }];
		const screen = await mount();
		await expect.element(screen.getByTestId("pair-reading-groups")).toBeVisible();
		expect(screen.getByTestId("galopin-enroll-command").elements()).toHaveLength(0);
		answer();
		await expect.element(screen.getByTestId("galopin-enroll-command")).toBeVisible();
	});
});

describe("the options are these and no others (ADR 0180)", () => {
	it("every exposed flag has a control on the screen", async () => {
		accounts.list = [
			{ id: "lab", isDefault: true },
			{ id: "other", isDefault: false },
		];
		expect(Object.keys(FLAG_CONTROLS).sort()).toEqual(exposedFlags().sort());
		const screen = await mount();
		await openAdvanced(screen);
		for (const testid of new Set(Object.values(FLAG_CONTROLS))) {
			await expect.element(screen.getByTestId(testid)).toBeInTheDocument();
		}
	});

	it("has no control for what pairing turns on or for what was removed, and no connection plumbing", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		for (const gone of [
			"enroll-allow-terminal",
			"enroll-max-terminals",
			"enroll-terminal-deployment-off",
			"enroll-allow-command-shell",
			"enroll-allow-background-subagents",
			"enroll-no-agent-tools",
			"enroll-allow-project-config",
			"enroll-no-vibe-search",
			"enroll-no-default-file-deny",
			"enroll-bill-to-default",
			"enroll-install-opencode",
			"enroll-engine",
			"enroll-limits",
		]) {
			expect(screen.getByTestId(gone).elements(), gone).toHaveLength(0);
		}
		// The only boxes and lists left: Force Pystino models, and the two lists.
		expect(screen.getByTestId("enroll-policy").getByRole("checkbox").elements()).toHaveLength(1);
		const text = screen.container.textContent ?? "";
		expect(text).not.toMatch(/auto-accept|auto accept|responder/i);
		for (const flag of ENROLL_FLAGS.filter((f) => !f.exposed)) {
			expect(text, flag.flag).not.toContain(`--${flag.flag}`);
		}
	});
});

describe("Install and configure", () => {
	it("sits outside Advanced, with Automatic, opencode, Mistral Vibe, goose and an already-installed entry", async () => {
		const screen = await mount();
		const select = screen.getByRole("combobox", { name: /Install and configure/ });
		await expect.element(select).toBeVisible();
		expect(
			[...(select.element() as HTMLSelectElement).options].map((option) => option.value)
		).toEqual(["auto", "opencode", "vibe", "goose", "none"]);
		expect(screen.getByTestId("enroll-advanced").element().contains(select.element())).toBe(false);
	});

	const choices: Array<[string, string, string]> = [
		["vibe", "sh -s -- --engine vibe &&\n", "--engine vibe --default-group"],
		["goose", "sh -s -- --engine goose &&\n", "--engine goose --default-group"],
		["none", "sh -s -- --engine opencode &&\n", "--engine opencode --default-group"],
	];
	for (const [value, install, policy] of choices) {
		it(`${value}: changes the install line and --engine`, async () => {
			const screen = await mount();
			await screen.getByTestId("enroll-install").selectOptions(value);
			await expect.element(screen.getByTestId("enroll-install")).toHaveValue(value);
			expect(command(screen)).toContain(install);
			expect(command(screen)).not.toContain("--with-opencode");
			expect(policyPart(screen)).toBe(policy);
			await screen.getByTestId("enroll-install").selectOptions("auto");
			expect(command(screen)).toBe(PLAIN);
		});
	}
});

describe("Bill to group", () => {
	it("is absent with one group, and the default is billed", async () => {
		accounts.list = [{ id: "only", isDefault: true }];
		const screen = await mount();
		await openAdvanced(screen);
		await new Promise((r) => setTimeout(r, 100));
		expect(screen.getByTestId("enroll-group").elements()).toHaveLength(0);
		expect(command(screen)).toBe(PLAIN);
	});

	it("is absent when the groups cannot be loaded, and the dialog still works", async () => {
		accounts.list = null;
		const screen = await mount();
		await openAdvanced(screen);
		await new Promise((r) => setTimeout(r, 100));
		expect(screen.getByTestId("enroll-group").elements()).toHaveLength(0);
		expect(command(screen)).toBe(PLAIN);
	});

	it("with several, lists the default first and selected; another prints --group for it", async () => {
		accounts.list = [
			{ id: "alpha", isDefault: false },
			{ id: "lab", isDefault: true },
			{ id: "zeta", isDefault: false },
		];
		const screen = await mount();
		await openAdvanced(screen);
		const select = screen.getByTestId("enroll-group");
		await expect.element(select).toHaveValue("");
		const options = [...(select.element() as HTMLSelectElement).options];
		expect(options.map((option) => option.value)).toEqual(["", "alpha", "zeta"]);
		expect(options[0].textContent?.trim()).toBe("lab (your default group)");
		expect(command(screen)).toBe(PLAIN);
		await select.selectOptions("zeta");
		expect(policyPart(screen)).toBe("--engine auto --group 'zeta'");
		await select.selectOptions("");
		expect(command(screen)).toBe(PLAIN);
	});

	it("with several and no default, asks outside Advanced and offers no command until chosen", async () => {
		accounts.list = [
			{ id: "alpha", isDefault: false },
			{ id: "zeta", isDefault: false },
		];
		codes.next = [`cerea_pc_${"a".repeat(43)}`];
		const screen = await mount();
		await expect.element(screen.getByTestId("pair-choose-group")).toBeVisible();
		for (const testid of ["galopin-enroll-command", "galopin-enroll-command-explicit"]) {
			expect(screen.getByTestId(testid).elements(), testid).toHaveLength(0);
		}
		const select = screen.getByTestId("enroll-group");
		await expect.element(select).toBeVisible();
		expect(screen.getByTestId("enroll-advanced").element().contains(select.element())).toBe(false);
		await select.selectOptions("zeta");
		expect(screen.getByTestId("pair-choose-group").elements()).toHaveLength(0);
		expect(policyPart(screen)).toBe("--engine auto --group 'zeta'");
		expect(command(screen)).not.toContain("--default-group");
		expect(screen.getByTestId("enroll-advanced-count").elements()).toHaveLength(0);
	});
});

describe("Force Pystino models", () => {
	it("is on by default; off prints --allow-opencode-provider", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		const force = screen.getByRole("checkbox", { name: /Force Pystino models/ });
		await expect.element(force).toBeChecked();
		expect(command(screen)).toBe(PLAIN);
		await force.click();
		expect(policyPart(screen)).toBe("--engine auto --default-group --allow-opencode-provider");
		await force.click();
		expect(command(screen)).toBe(PLAIN);
	});

	it("says for Vibe who signs in and who pays", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		const label = () => screen.getByTestId("enroll-force-pystino").element().closest("label");
		expect(label()?.textContent).toContain("opencode's free models");
		await screen.getByTestId("enroll-install").selectOptions("vibe");
		const text = label()?.textContent ?? "";
		expect(text).not.toContain("opencode");
		expect(text).toContain("galopin launch vibe -- --setup");
		expect(text).toContain("your own Mistral account");
		expect(text).toContain("system keyring");
		expect(text).toContain("not tracked here");
		expect(text).toContain("Mistral's terms");
	});

	it("is absent for goose, and a choice made before is not printed", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		await screen.getByTestId("enroll-force-pystino").click();
		await screen.getByTestId("enroll-install").selectOptions("goose");
		await expect.element(screen.getByTestId("enroll-force-pystino")).not.toBeInTheDocument();
		expect(policyPart(screen)).toBe("--engine goose --default-group");
	});
});

describe("the administrator's switch for models outside Pystino", () => {
	it("off: Force Pystino models is ticked, cannot be unticked and says why", async () => {
		const screen = await mount({ codeOwnModels: false });
		await openAdvanced(screen);
		const box = screen.getByTestId("enroll-force-pystino");
		await expect.element(box).toBeChecked();
		await expect.element(box).toBeDisabled();
		await expect
			.element(screen.getByTestId("enroll-force-locked"))
			.toHaveTextContent("Your administrator allows only Pystino's models.");
		expect(command(screen)).not.toContain("--allow-opencode-provider");
	});

	it("on: it can be unticked, and no sentence is shown", async () => {
		const screen = await mount({ codeOwnModels: true });
		await openAdvanced(screen);
		await screen.getByTestId("enroll-force-pystino").click();
		await expect.element(screen.getByTestId("enroll-force-locked")).not.toBeInTheDocument();
		expect(command(screen)).toContain("--allow-opencode-provider");
	});
});

describe("folders and hidden files", () => {
	it("workspace folders: one flag per entry, quoted, blank rows ignored", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		const list = screen.getByTestId("enroll-workspace-roots");
		await list.getByRole("button", { name: "Add" }).click();
		await list.getByRole("button", { name: "Add" }).click();
		await list.getByRole("textbox", { name: "Workspace folders. 1" }).fill("/home/me/my projects");
		expect(policyPart(screen)).toBe(
			"--engine auto --default-group --workspace-root '/home/me/my projects'"
		);
		await list.getByRole("textbox", { name: "Workspace folders. 2" }).fill("/srv/b");
		await list.getByRole("button", { name: "Remove workspace folders. 1" }).click();
		expect(policyPart(screen)).toBe("--engine auto --default-group --workspace-root '/srv/b'");
	});

	it("hide files: a repeatable glob list, quoted", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		const list = screen.getByTestId("enroll-file-deny");
		await list.getByRole("button", { name: "Add" }).click();
		await list.getByRole("textbox", { name: "Hide files. 1" }).fill("config/*.pem");
		expect(policyPart(screen)).toBe("--engine auto --default-group --file-deny 'config/*.pem'");
	});
});

describe("Advanced", () => {
	it("is collapsed by default, with no count while everything is default", async () => {
		const screen = await mount();
		expect((screen.getByTestId("enroll-advanced").element() as HTMLDetailsElement).open).toBe(
			false
		);
		expect(screen.getByTestId("enroll-advanced-count").elements()).toHaveLength(0);
	});

	it("keeps a non-default value in the preview after it is collapsed again, and counts it", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		await screen.getByTestId("enroll-force-pystino").click();
		const list = screen.getByTestId("enroll-workspace-roots");
		await list.getByRole("button", { name: "Add" }).click();
		await list.getByRole("textbox", { name: "Workspace folders. 1" }).fill("/srv/a");
		toggleAdvanced(screen);
		expect(policyPart(screen)).toBe(
			"--engine auto --default-group --allow-opencode-provider --workspace-root '/srv/a'"
		);
		await expect
			.element(screen.getByTestId("enroll-advanced-count"))
			.toMatchTextContent("2 changed");
	});
});

/**
 * The Docker switch: "On this computer" (the default) or "In a Docker
 * container", which prints one `docker run` of this release's image. The
 * flags are the same either way; what only makes sense on a computer (the
 * download, choosing what to install) is not offered in Docker.
 */
describe("the Docker switch", () => {
	const NATIVE = "On this computer";
	const DOCKER = "In a Docker container";

	function radio(screen: Screen, name: string) {
		return screen.getByRole("radio", { name });
	}
	async function chooseDocker(screen: Screen) {
		await radio(screen, DOCKER).click();
		await expect.element(radio(screen, DOCKER)).toBeChecked();
	}
	async function chooseNative(screen: Screen) {
		await radio(screen, NATIVE).click();
		await expect.element(radio(screen, NATIVE)).toBeChecked();
	}
	/** What an untouched dialog prints in Docker mode (the pairing is kept by default). */
	const dockerCommand = (extra: Record<string, unknown> = {}) =>
		buildDockerCommand({
			origin: ORIGIN,
			issuer: ISSUER,
			gatewayOrigin: GATEWAY,
			version: APP_VERSION,
			keepPairing: true,
			...extra,
		});

	it("opens on this computer, as a radio group of two, with the native command", async () => {
		const screen = await mount();
		await expect
			.element(screen.getByRole("radiogroup", { name: "Where the agent runs" }))
			.toBeVisible();
		expect(
			screen.getByRole("radiogroup", { name: "Where the agent runs" }).getByRole("radio").elements()
		).toHaveLength(2);
		await expect.element(radio(screen, NATIVE)).toBeChecked();
		await expect.element(radio(screen, DOCKER)).not.toBeChecked();
		expect(command(screen)).toBe(PLAIN);
		// Docker's own controls are not there until it is chosen.
		expect(screen.getByTestId("pair-docker-name").elements()).toHaveLength(0);
		expect(screen.getByTestId("pair-docker-keep").elements()).toHaveLength(0);
	});

	it("says that a computer paired again keeps its other settings", async () => {
		const screen = await mount();
		await expect
			.element(screen.getByTestId("pair-again-note"))
			.toMatchTextContent(/keeps the other settings.*galopin reset/);
		// The list is given once, in the paragraph the note follows.
		const again = screen.getByTestId("pair-again-note").element();
		expect(screen.getByTestId("pair-allows").element().contains(again)).toBe(true);
		expect(again.textContent).not.toContain("terminals");
		// A container keeps them only with its volume, and has no galopin at hand to reset.
		await chooseDocker(screen);
		await expect
			.element(screen.getByTestId("pair-again-note"))
			.toMatchTextContent(/keeps the other settings/);
		await expect.element(screen.getByTestId("pair-again-note")).not.toMatchTextContent(/reset/);
		await screen.getByTestId("pair-docker-keep").click();
		expect(screen.getByTestId("pair-again-note").elements()).toHaveLength(0);
	});

	it("choosing Docker prints the docker run of this Cerea's image, with the dialog's own flags", async () => {
		const screen = await mount();
		await chooseDocker(screen);
		const text = command(screen);
		expect(text).toBe(dockerCommand());
		expect(text.startsWith("docker run -it --rm")).toBe(true);
		expect(text).toContain(`${GALOPIN_IMAGE}:${APP_VERSION} `);
		expect(text).toContain("--hostname sandbox");
		expect(text).not.toContain("install.sh");
		expect(text).not.toContain("galopin run");
		expect(policyPart(screen)).toBe("--engine opencode --default-group");
		await expect
			.element(screen.getByTestId("pair-explain"))
			.toMatchTextContent("The container enrolls, then runs the agent");
		await expect.element(screen.getByText("Enroll and run in Docker")).toBeVisible();
	});

	it("the arrow keys move the choice, as in any radio group", async () => {
		const screen = await mount();
		(radio(screen, NATIVE).element() as HTMLElement).focus();
		await userEvent.keyboard("{ArrowRight}");
		await expect.element(radio(screen, DOCKER)).toBeChecked();
		expect(command(screen)).toContain(`${GALOPIN_IMAGE}:${APP_VERSION}`);
		await userEvent.keyboard("{ArrowLeft}");
		await expect.element(radio(screen, NATIVE)).toBeChecked();
		expect(command(screen)).toBe(PLAIN);
	});

	it("what only makes sense on a computer is hidden in Docker: the download and what to install", async () => {
		const screen = await mount();
		await expect.element(screen.getByText("Download manually")).toBeVisible();
		await screen.getByTestId("enroll-install").selectOptions("vibe");

		await chooseDocker(screen);
		expect(screen.getByText("Download manually").elements()).toHaveLength(0);
		expect(screen.getByTestId("pair-download").elements()).toHaveLength(0);
		expect(screen.getByTestId("enroll-install").elements()).toHaveLength(0);
		// The image carries opencode only: a choice made before does not leak into its command.
		expect(policyPart(screen)).toBe("--engine opencode --default-group");

		await chooseNative(screen);
		await expect.element(screen.getByText("Download manually")).toBeVisible();
		await expect.element(screen.getByTestId("enroll-install")).toBeVisible();
	});

	for (const choice of ["goose", "vibe", "none"]) {
		it(`${choice} chosen on the computer never reaches the Docker command`, async () => {
			const screen = await mount();
			await screen.getByTestId("enroll-install").selectOptions(choice);
			await chooseDocker(screen);
			expect(command(screen)).toBe(dockerCommand());
			await chooseNative(screen);
			await expect
				.element(screen.getByTestId("enroll-install"))
				.toHaveValue(choice === "none" ? "none" : "auto");
		});
	}

	it("the computer name: shown only in Docker, 'sandbox' to start with, cleaned into --hostname", async () => {
		const screen = await mount();
		await chooseDocker(screen);
		const name = screen.getByTestId("pair-docker-name");
		await expect.element(name).toHaveValue("sandbox");
		await name.fill("My Build_Box 2");
		expect(command(screen)).toContain("--hostname my-build-box-2 \\\n");
		expect(command(screen)).toBe(dockerCommand({ name: "my-build-box-2" }));
		// A shell metacharacter never reaches the command.
		await name.fill("x; rm -rf /");
		expect(command(screen)).toContain("--hostname x-rm-rf ");
		expect(command(screen)).not.toContain("rm -rf /");
		// Nothing usable left: the default, not an empty --hostname.
		await name.fill("***");
		expect(command(screen)).toContain("--hostname sandbox ");
		// Leaving the field shows the name the command uses.
		await name.fill("CI Box");
		(name.element() as HTMLInputElement).blur();
		await expect.element(name).toHaveValue("ci-box");
	});

	it("the name follows the keep-pairing volume, and the name is not part of the native command", async () => {
		const screen = await mount();
		await chooseDocker(screen);
		await screen.getByTestId("pair-docker-name").fill("lab");
		expect(command(screen)).toContain("-v galopin-lab:/home/galopin");
		await chooseNative(screen);
		expect(command(screen)).toBe(PLAIN);
		expect(command(screen)).not.toContain("lab");
	});

	it("keeping the pairing is on to start with; unticking removes the volume line and the restart note, ticking brings them back", async () => {
		const screen = await mount();
		await chooseDocker(screen);
		const keep = screen.getByTestId("pair-docker-keep");
		await expect.element(keep).toBeChecked();
		expect(command(screen)).toBe(dockerCommand());
		expect(command(screen)).toContain("-v galopin-sandbox:/home/galopin");
		await expect
			.element(screen.getByTestId("pair-docker-keep-note"))
			.toMatchTextContent("run the same command without start and the flags");

		await keep.click();
		await expect.element(keep).not.toBeChecked();
		expect(command(screen)).toBe(dockerCommand({ keepPairing: false }));
		expect(command(screen)).not.toContain("-v galopin-");
		expect(screen.getByTestId("pair-docker-keep-note").elements()).toHaveLength(0);

		await keep.click();
		expect(command(screen)).toBe(dockerCommand());
		await expect.element(screen.getByTestId("pair-docker-keep-note")).toBeVisible();
	});

	it("warns that the first run is interactive and must not be started with -d --restart", async () => {
		const screen = await mount();
		expect(screen.getByTestId("pair-docker-no-detach").elements()).toHaveLength(0);
		await chooseDocker(screen);
		await expect
			.element(screen.getByTestId("pair-docker-no-detach"))
			.toMatchTextContent(
				"Run this first command as it is, in the foreground: do not add -d or --restart, because a container that cannot sign in would restart in a loop."
			);
	});

	it("says workspace folders are paths inside the container, and that /workspace is the project", async () => {
		const screen = await mount();
		expect(screen.getByTestId("pair-docker-paths").elements()).toHaveLength(0);
		await chooseDocker(screen);
		await expect
			.element(screen.getByTestId("pair-docker-paths"))
			.toMatchTextContent("paths inside the container");
		await expect.element(screen.getByTestId("pair-docker-paths")).toMatchTextContent("/workspace");
		expect(command(screen)).toContain('-v "$PWD":/workspace');
	});

	it("the policy flags are the same in both modes, but the image's one engine", async () => {
		accounts.list = [
			{ id: "lab", isDefault: true },
			{ id: "zeta", isDefault: false },
		];
		const screen = await mount();
		await openAdvanced(screen);
		await screen.getByTestId("enroll-group").selectOptions("zeta");
		await screen.getByTestId("enroll-force-pystino").click();
		const list = screen.getByTestId("enroll-workspace-roots");
		await list.getByRole("button", { name: "Add" }).click();
		await list.getByRole("textbox", { name: "Workspace folders. 1" }).fill("/workspace/my app");
		const native = policyPart(screen);
		expect(native).toBe(
			"--engine auto --group 'zeta' --allow-opencode-provider --workspace-root '/workspace/my app'"
		);
		await chooseDocker(screen);
		expect(policyPart(screen)).toBe(native.replace("--engine auto", "--engine opencode"));
		await chooseNative(screen);
		expect(policyPart(screen)).toBe(native);
	});

	it("switching back restores the native command and its explanation, untouched", async () => {
		const screen = await mount();
		await chooseDocker(screen);
		await screen.getByTestId("pair-docker-keep").click();
		await chooseNative(screen);
		expect(command(screen)).toBe(PLAIN);
		await expect
			.element(screen.getByTestId("pair-explain"))
			.toMatchTextContent("signs the computer into your account");
		await expect.element(screen.getByText("Install, enroll and run")).toBeVisible();
		expect(screen.getByTestId("pair-docker-options").elements()).toHaveLength(0);
	});

	it("remembers nothing: no storage is written, and a new dialog opens on this computer again", async () => {
		localStorage.clear();
		sessionStorage.clear();
		const first = await mount();
		await chooseDocker(first);
		await first.getByTestId("pair-docker-keep").click();
		await first.getByTestId("pair-docker-name").fill("kept");
		// Keys the dialog (or the app) wrote. Vitest's own browser UI keeps a "vitest-ui_*" key
		// in this origin's storage while it runs locally (the UI is off in CI's headless runs),
		// and can write it right after the test's clear(): it is not the app's.
		const appKeys = (storage: Storage) =>
			Object.keys(storage).filter((key) => !key.startsWith("vitest-"));
		expect(appKeys(localStorage)).toEqual([]);
		expect(appKeys(sessionStorage)).toEqual([]);
		expect(document.cookie).not.toMatch(/docker|pair/i);
		first.unmount();

		const second = await mount();
		await expect.element(radio(second, NATIVE)).toBeChecked();
		expect(command(second)).toBe(PLAIN);
		second.unmount();
	});

	it("the pending list and its buttons are the same in both modes", async () => {
		const screen = await mount();
		await chooseDocker(screen);
		await expect.element(screen.getByText("Waiting for confirmation")).toBeVisible();
		await expect.element(screen.getByText("No computer has checked in yet.")).toBeVisible();
	});
});

/**
 * Step 3, "Keep it running": `galopin service install` for the computer, with the Linux linger
 * hint or the macOS log, and the detached `docker run -d --restart unless-stopped` for Docker
 * (only once the pairing is kept in a volume). The connectors-only pairing (the Mac app, and the
 * connectors panel) keeps itself running and never mounts this dialog, so it shows no such step.
 */
describe("keep it running", () => {
	const INSTALL = "~/.local/bin/galopin service install";
	const text = (screen: Screen, id: string) =>
		screen.getByTestId(id).element().textContent?.trim() ?? "";

	it("on a computer prints the service command, what it does and how to undo it", async () => {
		const screen = await mount();
		await expect.element(screen.getByText("Keep it running")).toBeVisible();
		expect(text(screen, "galopin-keep-command")).toBe(INSTALL);
		await expect
			.element(screen.getByText(/starts galopin when you log in and restarts it if it stops/))
			.toBeVisible();
		expect(text(screen, "galopin-keep-undo")).toBe("~/.local/bin/galopin service uninstall");
		// The third step comes after the pending list.
		const all = document.body.textContent ?? "";
		expect(all.indexOf("Waiting for confirmation")).toBeLessThan(all.indexOf("Keep it running"));
	});

	it("Linux adds the linger hint for servers, macOS names the log instead", async () => {
		const screen = await mount();
		await screen.getByRole("radio", { name: "Linux" }).click();
		expect(text(screen, "galopin-keep-linger")).toBe('loginctl enable-linger "$USER"');
		expect(screen.getByTestId("pair-keep-macos").elements()).toHaveLength(0);
		await screen.getByRole("radio", { name: "macOS" }).click();
		expect(screen.getByTestId("pair-keep-linger").elements()).toHaveLength(0);
		await expect.element(screen.getByTestId("pair-keep-macos")).toMatchTextContent("galopin.log");
		// The command itself is the same on both.
		expect(text(screen, "galopin-keep-command")).toBe(INSTALL);
	});

	const DETACHED = (name: string) =>
		[
			"docker run -d --restart unless-stopped",
			`--name galopin-${name}`,
			`--hostname ${name}`,
			`-v galopin-${name}:/home/galopin`,
			'-v "$PWD":/workspace',
			`${GALOPIN_IMAGE}:${APP_VERSION}`,
		].join(" \\\n  ");
	const UNSAVED =
		'The first run above has no saved pairing: tick "Keep the pairing across restarts" and run it again first, or this container will have nothing to start from.';

	it("in Docker prints the detached command with the pairing kept, and no note", async () => {
		const screen = await mount();
		await screen.getByRole("radio", { name: "In a Docker container" }).click();
		// The interactive first run stays as it was.
		expect(command(screen).startsWith("docker run -it --rm")).toBe(true);
		expect(text(screen, "galopin-keep-command")).toBe(DETACHED("sandbox"));
		expect(text(screen, "galopin-keep-undo")).toBe("docker rm -f galopin-sandbox");
		expect(screen.getByTestId("pair-keep-docker-unsaved").elements()).toHaveLength(0);

		await screen.getByTestId("pair-docker-name").fill("build-box");
		expect(text(screen, "galopin-keep-command")).toBe(DETACHED("build-box"));
		expect(screen.getByTestId("galopin-keep-linger").elements()).toHaveLength(0);
	});

	it("in Docker with the pairing not kept, still prints the command, with the note above it", async () => {
		const screen = await mount();
		await screen.getByRole("radio", { name: "In a Docker container" }).click();
		await screen.getByTestId("pair-docker-keep").click();
		await expect
			.element(screen.getByTestId("pair-keep-docker-unsaved"))
			.toMatchTextContent(UNSAVED);
		expect(text(screen, "galopin-keep-command")).toBe(DETACHED("sandbox"));
		expect(text(screen, "galopin-keep-undo")).toBe("docker rm -f galopin-sandbox");

		await screen.getByTestId("pair-docker-keep").click();
		expect(screen.getByTestId("pair-keep-docker-unsaved").elements()).toHaveLength(0);
	});
});

describe("the pairing code", () => {
	const CODE = `cerea_pc_${"a".repeat(43)}`;
	const NEXT = `cerea_pc_${"b".repeat(43)}`;
	const text = (screen: Screen, testid: string) =>
		screen.getByTestId(testid).element().textContent?.trim() ?? "";
	const computer = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
		id,
		name: `box-${id}`,
		status,
		backends: [],
		policy: {},
		credentialState: "ok",
		online: true,
		createdAt: new Date(),
		agentVersion: APP_VERSION,
		...extra,
	});

	it("goes on the enroll step alone, in the short command and the long one, and is said to be private", async () => {
		codes.next = [CODE];
		const screen = await mount();
		await expect.element(screen.getByTestId("pair-code-note")).toBeVisible();
		for (const testid of ["galopin-enroll-command", "galopin-enroll-command-explicit"]) {
			const steps = text(screen, testid).split(" &&\n");
			expect(steps).toHaveLength(3);
			expect(
				steps[1].startsWith(`GALOPIN_PAIR_CODE='${CODE}' \\\n~/.local/bin/galopin enroll`)
			).toBe(true);
			expect(steps[0] + steps[2]).not.toContain("GALOPIN_PAIR_CODE");
		}
		expect(text(screen, "galopin-keep-command")).not.toContain("GALOPIN_PAIR_CODE");
	});

	it("is set for docker and passed on by name, and the detached command carries none", async () => {
		codes.next = [CODE];
		const screen = await mount();
		await screen.getByRole("radio", { name: "In a Docker container" }).click();
		await expect.element(screen.getByTestId("pair-code-note")).toBeVisible();
		const run = command(screen);
		expect(run.startsWith(`GALOPIN_PAIR_CODE='${CODE}' docker run -it --rm`)).toBe(true);
		expect(run).toContain(" \\\n  -e GALOPIN_PAIR_CODE \\\n");
		expect(run.split(CODE)).toHaveLength(2);
		expect(text(screen, "galopin-keep-command")).not.toContain("GALOPIN_PAIR_CODE");
	});

	it("is left out when it cannot be minted", async () => {
		const screen = await mount();
		await expect.poll(() => codes.asked).toBeGreaterThan(0);
		expect(command(screen)).toBe(PLAIN);
		expect(screen.getByTestId("pair-code-note").elements()).toHaveLength(0);
	});

	it("is renewed after five minutes, dropped when it cannot be, and no longer asked for once closed", async () => {
		vi.useFakeTimers({
			toFake: ["Date", "setInterval", "clearInterval"],
			shouldAdvanceTime: true,
		});
		codes.next = [CODE, NEXT];
		const screen = await mount();
		await expect.poll(() => command(screen)).toContain(CODE);
		await vi.advanceTimersByTimeAsync(4 * 60_000);
		expect(codes.asked).toBe(1);
		await vi.advanceTimersByTimeAsync(61_000);
		await expect.poll(() => command(screen)).toContain(NEXT);
		// No more codes: what cannot be renewed is not printed, and it is asked for again.
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		await expect.poll(() => command(screen)).toBe(PLAIN);
		codes.next = [CODE];
		await vi.advanceTimersByTimeAsync(65_000);
		await expect.poll(() => command(screen)).toContain(CODE);

		await unmountRendered();
		const asked = codes.asked;
		await vi.advanceTimersByTimeAsync(20 * 60_000);
		expect(codes.asked).toBe(asked);
	});

	it("is replaced when a computer is rejected, which drops the one printed", async () => {
		listed.devices = [computer("w", "pending")];
		codes.next = [CODE, NEXT];
		const screen = await mount();
		await expect.poll(() => command(screen)).toContain(CODE);
		await screen.getByRole("button", { name: "Reject" }).click();
		await expect.poll(() => command(screen)).toContain(NEXT);
	});

	it("closes on a computer that shows up paired, once, and not for one paired already", async () => {
		const onpaired = vi.fn();
		const before = [computer("a", "paired"), computer("w", "pending")];
		listed.devices = before;
		const screen = await mount({}, onpaired);
		await expect.element(screen.getByText("box-w")).toBeVisible();
		await refreshCodeDevices();
		listed.devices = [
			...before,
			computer("p", "pending"),
			computer("c", "paired", { cloudEnvironmentId: "env" }),
		];
		await refreshCodeDevices();
		await expect.element(screen.getByText("box-p")).toBeVisible();
		expect(onpaired).not.toHaveBeenCalled();

		listed.devices = [...before, computer("new", "paired")];
		await refreshCodeDevices();
		await expect.poll(() => onpaired.mock.calls.length).toBe(1);
		expect(onpaired.mock.calls[0][0]).toMatchObject({ id: "new" });
		listed.devices = [computer("a", "paired"), computer("w", "paired"), computer("new", "paired")];
		await refreshCodeDevices();
		await new Promise((r) => setTimeout(r, 200));
		expect(onpaired).toHaveBeenCalledTimes(1);
	});
});
