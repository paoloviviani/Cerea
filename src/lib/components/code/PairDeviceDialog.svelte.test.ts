import { describe, it, expect, vi, afterEach } from "vitest";
import { page as browserPage, userEvent } from "vitest/browser";
import { renderWithApp, unmountRendered } from "#lib/components/__tests__/renderWithApp.ts";
import PairDeviceDialog from "./PairDeviceDialog.svelte";
import { buildDockerCommand, buildEnrollCommand, GALOPIN_IMAGE } from "#lib/codeEnrollCommand.ts";
import { APP_VERSION } from "#lib/utils/appVersion.ts";
import { ENROLL_FLAGS } from "#lib/enrollFlags.ts";
import { FLAG_CONTROLS, exposedFlags } from "#lib/codeEnrollPolicy.ts";

/**
 * The enrollment dialog prints the command a person runs on their machine,
 * and offers every enroll flag that sets machine policy so nobody edits the
 * printed command by hand. Pinned here: every exposed flag has a control; the
 * untouched dialog prints exactly the defaults — `enroll`'s own, plus the one
 * deliberate divergence, Bill to my default group ticked; each control emits
 * exactly its flag; there are no machine limits, so no `--limit` (ADR 0109);
 * Advanced is collapsed by default yet never hides a choice from the preview;
 * and no word of auto-accept survives.
 */
vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));

const listed = vi.hoisted(() => ({ devices: [] as Array<Record<string, unknown>> }));

vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	listDevices: async () => ({ devices: listed.devices }),
}));

const ISSUER = "https://issuer.example/realms/r";
const GATEWAY = "https://gw.example";
const ORIGIN = "https://chat.example";

afterEach(async () => {
	listed.devices = [];
	await unmountRendered();
});

function mount(data: Record<string, unknown> = {}) {
	return renderWithApp(
		PairDeviceDialog,
		{ onclose: () => {}, onpaired: () => {} },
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

/** The command an untouched dialog prints: the plain enroll one plus
 * `--default-group`, the one policy flag the dialog ticks by default. */
const PLAIN = buildEnrollCommand({ origin: ORIGIN, issuer: ISSUER, gatewayOrigin: GATEWAY });
/** The command with no policy flag at all: what the dialog prints with the
 * billing box unticked — the one control whose default is not enroll's own. */
const BARE = buildEnrollCommand({
	origin: ORIGIN,
	issuer: ISSUER,
	gatewayOrigin: GATEWAY,
	billToDefault: false,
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
	await expect.element(screen.getByTestId("enroll-no-files")).toBeVisible();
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

	it("opens with every default, and prints exactly the defaults: --default-group, nothing else", async () => {
		await browserPage.viewport(1200, 1000);
		const screen = await mount();
		await expect.element(screen.getByText("Pair a computer")).toBeVisible();
		expect(command(screen)).toBe(PLAIN);
		expect(policyPart(screen)).toBe("--default-group");
		await openAdvanced(screen);
		await expect.element(screen.getByTestId("enroll-bill-to-default")).toBeChecked();
	});

	it("no longer says the options are fixed limits (ADR 0109)", async () => {
		const screen = await mount();
		await expect.element(screen.getByTestId("enroll-policy")).toBeVisible();
		expect(screen.getByTestId("enroll-fixed-note").elements()).toHaveLength(0);
		expect(document.body.textContent).not.toContain("will ever allow");
	});

	it("mentions no auto-accept, no responder, anywhere", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		const text = screen.container.textContent ?? "";
		expect(text).not.toMatch(/auto-accept|auto accept|responder/i);
		expect(screen.getByRole("checkbox", { name: /auto-accept/i }).elements()).toHaveLength(0);
	});

	it("keeps the plain-words sentences for the two it had: the project's own setup, Install opencode", async () => {
		const screen = await mount();
		await expect
			.element(screen.getByRole("checkbox", { name: /Use a project's own opencode setup/ }))
			.toBeVisible();
		await expect.element(screen.getByRole("checkbox", { name: /Install opencode/ })).toBeVisible();
		expect(screen.getByTestId("enroll-allow-project-config").element()).not.toBeChecked();
	});
});

describe("every exposed flag has a control", () => {
	it("the control table is exactly the exposed flags, and each control is on the screen", async () => {
		expect(Object.keys(FLAG_CONTROLS).sort()).toEqual(exposedFlags().sort());
		const screen = await mount();
		await openAdvanced(screen);
		// Terminals are on by default, so their cap is on the screen too.
		for (const testid of Object.values(FLAG_CONTROLS)) {
			await expect.element(screen.getByTestId(testid)).toBeInTheDocument();
		}
	});

	it("none of the connection plumbing has one", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		const text = screen.container.textContent ?? "";
		for (const flag of ENROLL_FLAGS.filter((f) => !f.exposed)) {
			expect(text, flag.flag).not.toContain(`--${flag.flag}`);
		}
	});
});

describe("each control emits exactly its flag", () => {
	const checkboxes: Array<[string, string, string, boolean]> = [
		// testid, flag, label, needs Advanced open. Terminals, the command shell and
		// background subagents are on by default: clicking turns them off. The
		// billing box is not here: it is ticked by default, so clicking REMOVES
		// its flag, and it has its own test below.
		["enroll-allow-terminal", "--no-terminal", "terminals off", true],
		["enroll-allow-project-config", "--allow-project-config", "trust repos", false],
		["enroll-allow-command-shell", "--no-command-shell", "command shell off", true],
		["enroll-allow-background-subagents", "--no-background-subagents", "background off", true],
		["enroll-no-agent-tools", "--no-agent-tools", "no agent tools", true],
		["enroll-allow-free-models", "--allow-free-models", "free models", true],
		["enroll-allow-opencode-provider", "--allow-opencode-provider", "opencode provider", true],
		["enroll-no-files", "--no-files", "no files", true],
		["enroll-no-default-file-deny", "--no-default-file-deny", "no default deny", true],
	];
	for (const [testid, flag, label, advanced] of checkboxes) {
		it(`${label}: clicking adds ${flag} and nothing else, clicking again removes it`, async () => {
			const screen = await mount();
			if (advanced) await openAdvanced(screen);
			await screen.getByTestId(testid).click();
			// --default-group was already there: the billing box is ticked
			// before the click, and stays ticked.
			expect(policyPart(screen)).toBe(`--default-group ${flag}`);
			await screen.getByTestId(testid).click();
			expect(command(screen)).toBe(PLAIN);
		});
	}

	it("bill to my default group: ticked by default; unticking removes --default-group alone, ticking again restores it", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		await expect.element(screen.getByTestId("enroll-bill-to-default")).toBeChecked();
		expect(policyPart(screen)).toBe("--default-group");
		await screen.getByTestId("enroll-bill-to-default").click();
		expect(policyPart(screen)).toBe("");
		expect(command(screen)).toBe(BARE);
		await screen.getByTestId("enroll-bill-to-default").click();
		expect(policyPart(screen)).toBe("--default-group");
		expect(command(screen)).toBe(PLAIN);
	});

	it("edit files from Cerea: ticked by default and printing nothing; unticking prints --no-file-write alone, ticking again removes it", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		await expect.element(screen.getByTestId("enroll-allow-file-write")).toBeChecked();
		await expect.element(screen.getByText("Edit files from Cerea.")).toBeInTheDocument();
		expect(policyPart(screen)).toBe("--default-group");
		await screen.getByTestId("enroll-allow-file-write").click();
		expect(policyPart(screen)).toBe("--default-group --no-file-write");
		await screen.getByTestId("enroll-allow-file-write").click();
		expect(policyPart(screen)).toBe("--default-group");
		expect(command(screen)).toBe(PLAIN);
	});

	it("Install opencode has the served installer fetch the pinned release, and is not a policy flag", async () => {
		const screen = await mount();
		await screen.getByTestId("enroll-install-opencode").click();
		expect(command(screen)).toContain("install.sh' | sh -s -- --with-opencode &&\n");
		expect(policyPart(screen)).toBe("--default-group");
	});

	it("the engine: opencode by default and printing nothing; goose adds --engine goose and swaps the install line", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		const engine = screen.getByTestId("enroll-engine");
		await expect.element(engine).toHaveValue("opencode");
		expect(command(screen)).not.toContain("--engine");
		await engine.selectOptions("goose");
		expect(command(screen)).toContain("install.sh' | sh -s -- --engine goose &&");
		expect(policyPart(screen)).toBe("--engine goose --default-group");
		await engine.selectOptions("opencode");
		expect(command(screen)).toBe(PLAIN);
	});

	it("max terminals: shown while terminals are on, emitted when not 8", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		const number = screen.getByTestId("enroll-max-terminals");
		await expect.element(number).toHaveValue(8);
		expect(policyPart(screen)).toBe("--default-group");
		await number.fill("3");
		expect(policyPart(screen)).toBe("--default-group --max-terminals 3");
		await number.fill("8");
		expect(policyPart(screen)).toBe("--default-group");
		// An unusable number says so, and the command keeps the default rather
		// than print a flag enroll would refuse.
		await number.fill("0");
		await expect.element(screen.getByTestId("enroll-max-terminals-problem")).toBeVisible();
		expect(policyPart(screen)).toBe("--default-group");
		// Turning terminals off hides the cap and forgets it in the command.
		await number.fill("3");
		await screen.getByTestId("enroll-allow-terminal").click();
		expect(screen.getByTestId("enroll-max-terminals").elements()).toHaveLength(0);
		expect(policyPart(screen)).toBe("--default-group --no-terminal");
	});

	it("workspace roots: a repeatable list, one flag per entry, blank rows ignored", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		const list = screen.getByTestId("enroll-workspace-roots");
		await list.getByRole("button", { name: "Add" }).click();
		await list.getByRole("button", { name: "Add" }).click();
		await list.getByRole("textbox", { name: "Workspace folders. 1" }).fill("/srv/a");
		expect(policyPart(screen)).toBe("--default-group --workspace-root '/srv/a'");
		await list.getByRole("textbox", { name: "Workspace folders. 2" }).fill("/srv/b");
		expect(policyPart(screen)).toBe(
			"--default-group --workspace-root '/srv/a' --workspace-root '/srv/b'"
		);
		await list.getByRole("button", { name: "Remove workspace folders. 1" }).click();
		expect(policyPart(screen)).toBe("--default-group --workspace-root '/srv/b'");
	});

	it("file deny: a repeatable glob list", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		const list = screen.getByTestId("enroll-file-deny");
		await list.getByRole("button", { name: "Add" }).click();
		await list.getByRole("textbox", { name: "Hide files. 1" }).fill("*.secret");
		expect(policyPart(screen)).toBe("--default-group --file-deny '*.secret'");
	});

	it("the old fixed-answer checkboxes and the dead secrets control are gone", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		for (const gone of [
			"enroll-fixed-answers",
			"enroll-allow-outside-project",
			"enroll-allow-secret-reads",
			"enroll-ceiling",
		]) {
			expect(screen.getByTestId(gone).elements(), gone).toHaveLength(0);
		}
		await expect
			.element(screen.getByText("Agents may read secret files without asking."))
			.not.toBeInTheDocument();
		expect(command(screen)).toBe(PLAIN);
	});
});

describe("no machine limits (ADR 0109)", () => {
	it("has no limits table, no commands pills and no limit warning, in the common part or under Advanced", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		for (const gone of [
			"enroll-limits",
			"enroll-limits-note",
			"enroll-limit-rows",
			"enroll-limit-command",
			"enroll-limit-edit",
			"enroll-command-run-warning",
		]) {
			expect(screen.getByTestId(gone).elements(), gone).toHaveLength(0);
		}
		expect(document.body.textContent).not.toMatch(
			/What this machine lets|Never refuses|Stop the turn/
		);
	});

	it("prints no --limit and no old alias flag, whatever is chosen", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		await screen.getByTestId("enroll-allow-command-shell").click();
		await screen.getByTestId("enroll-no-agent-tools").click();
		expect(command(screen)).not.toContain("--limit");
		expect(command(screen)).not.toContain("permission-");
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
		await screen.getByTestId("enroll-allow-command-shell").click();
		await screen.getByTestId("enroll-no-files").click();
		// Collapse it.
		toggleAdvanced(screen);
		expect((screen.getByTestId("enroll-advanced").element() as HTMLDetailsElement).open).toBe(
			false
		);
		expect(policyPart(screen)).toBe("--default-group --no-command-shell --no-files");
		await expect
			.element(screen.getByTestId("enroll-advanced-count"))
			.toMatchTextContent("2 changed");
	});

	it("shows a list value typed under Advanced in the preview while collapsed", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		const list = screen.getByTestId("enroll-workspace-roots");
		await list.getByRole("button", { name: "Add" }).click();
		await list.getByRole("textbox", { name: "Workspace folders. 1" }).fill("/srv/a");
		toggleAdvanced(screen);
		expect(policyPart(screen)).toBe("--default-group --workspace-root '/srv/a'");
	});
});

describe("quoting in the preview", () => {
	it("a path with spaces is one argument", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		const list = screen.getByTestId("enroll-workspace-roots");
		await list.getByRole("button", { name: "Add" }).click();
		await list.getByRole("textbox", { name: "Workspace folders. 1" }).fill("/home/me/my projects");
		expect(policyPart(screen)).toBe("--default-group --workspace-root '/home/me/my projects'");
	});

	it("a glob with * is quoted so the shell leaves it alone", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		const list = screen.getByTestId("enroll-file-deny");
		await list.getByRole("button", { name: "Add" }).click();
		await list.getByRole("textbox", { name: "Hide files. 1" }).fill("config/*.pem");
		expect(policyPart(screen)).toBe("--default-group --file-deny 'config/*.pem'");
	});
});

describe("project config and opencode's own providers", () => {
	it("cannot both be on: galopin refuses the pair, so the dialog never prints it", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		await screen.getByTestId("enroll-allow-project-config").click();
		expect(screen.getByTestId("enroll-allow-opencode-provider").element()).toBeDisabled();
		await screen.getByTestId("enroll-allow-project-config").click();
		await screen.getByTestId("enroll-allow-opencode-provider").click();
		expect(screen.getByTestId("enroll-allow-project-config").element()).toBeDisabled();
	});
});

describe("keeping the engine's own providers", () => {
	it("names Vibe with the Vibe engine, says who signs in and who pays, and prints the one flag next to Allow free models", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		const control = () =>
			screen.getByTestId("enroll-allow-opencode-provider").element().closest("label");
		expect(control()?.textContent).toContain("opencode");
		await screen.getByTestId("enroll-engine").selectOptions("vibe");
		const text = control()?.textContent ?? "";
		expect(text).toContain("Vibe");
		expect(text).not.toContain("opencode");
		expect(text).toContain("vibe --setup");
		expect(text).toContain("your own Mistral account");
		expect(text).toContain("system keyring");
		expect(text).toContain("not tracked here");
		expect(text).not.toContain("deployment");
		expect(text).toContain("Mistral's terms");
		// Independent of Allow free models: ticking one never ticks the other.
		await screen.getByTestId("enroll-allow-opencode-provider").click();
		await expect.element(screen.getByTestId("enroll-allow-free-models")).not.toBeChecked();
		expect(policyPart(screen)).toBe("--engine vibe --default-group --allow-opencode-provider");
		await screen.getByTestId("enroll-allow-free-models").click();
		expect(policyPart(screen)).toBe(
			"--engine vibe --default-group --allow-free-models --allow-opencode-provider"
		);
		// goose has no providers of its own to keep: the control stays as it was.
		await screen.getByTestId("enroll-engine").selectOptions("goose");
		expect(control()?.textContent).toContain("opencode");
	});
});

describe("the risky ones read as risky", () => {
	it("terminal, trusting repos, the command shell, and dropping the secret list carry the warning tone", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		for (const testid of [
			"enroll-allow-terminal",
			"enroll-allow-project-config",
			"enroll-allow-command-shell",
			"enroll-no-default-file-deny",
		]) {
			const label = screen.getByTestId(testid).element().closest("label");
			expect(label?.querySelector('[data-risky="true"]'), testid).not.toBeNull();
		}
		for (const testid of [
			"enroll-allow-background-subagents",
			"enroll-no-agent-tools",
			"enroll-allow-free-models",
			"enroll-no-files",
			"enroll-install-opencode",
		]) {
			const label = screen.getByTestId(testid).element().closest("label");
			expect(label?.querySelector('[data-risky="true"]'), testid).toBeNull();
		}
	});
});

describe("the deployment's terminal switch", () => {
	it("says the terminal is off for this deployment when it is", async () => {
		const screen = await mount({ codeTerminalEnabled: false });
		await openAdvanced(screen);
		await expect
			.element(screen.getByTestId("enroll-terminal-deployment-off"))
			.toMatchTextContent("Terminal is off for this deployment");
	});

	it("says nothing extra when the deployment offers terminals", async () => {
		const screen = await mount({ codeTerminalEnabled: true });
		await openAdvanced(screen);
		await expect.element(screen.getByTestId("enroll-allow-terminal")).toBeInTheDocument();
		expect(
			screen.container.querySelector("[data-testid='enroll-terminal-deployment-off']")
		).toBeNull();
	});
});

/**
 * The Docker switch: "On this computer" (the default) or "In a Docker
 * container", which prints one `docker run` of this release's image. The
 * flags are the same either way; what only makes sense on a computer (the
 * download, installing opencode, the goose engine) is not offered in Docker.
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

	it("choosing Docker prints the docker run of this Cerea's image, with the dialog's own flags", async () => {
		const screen = await mount();
		await chooseDocker(screen);
		const text = command(screen);
		expect(text).toBe(dockerCommand({ billToDefault: true }));
		expect(text.startsWith("docker run -it --rm")).toBe(true);
		expect(text).toContain(`${GALOPIN_IMAGE}:${APP_VERSION} `);
		expect(text).toContain("--hostname sandbox");
		expect(text).not.toContain("install.sh");
		expect(text).not.toContain("galopin run");
		expect(policyPart(screen)).toBe("--default-group");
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

	it("what only makes sense on a computer is hidden in Docker: the download, Install opencode, the goose engine", async () => {
		const screen = await mount();
		await expect.element(screen.getByText("Download manually")).toBeVisible();
		await expect.element(screen.getByTestId("enroll-install-opencode")).toBeVisible();
		await openAdvanced(screen);
		expect(screen.getByRole("option", { name: "goose" }).elements()).toHaveLength(1);

		await chooseDocker(screen);
		expect(screen.getByText("Download manually").elements()).toHaveLength(0);
		expect(screen.getByTestId("pair-download").elements()).toHaveLength(0);
		expect(screen.getByTestId("enroll-install-opencode").elements()).toHaveLength(0);
		expect(screen.getByRole("checkbox", { name: /Install opencode/ }).elements()).toHaveLength(0);
		expect(screen.getByRole("option", { name: "goose" }).elements()).toHaveLength(0);
		expect(screen.getByRole("option", { name: "Mistral Vibe" }).elements()).toHaveLength(0);
		await expect.element(screen.getByTestId("enroll-engine")).toHaveValue("opencode");
		// Nor does the engine's help text talk about a goose that is not in the image.
		expect(screen.getByTestId("enroll-advanced").element().textContent).not.toMatch(/goose|vibe/i);

		await chooseNative(screen);
		await expect.element(screen.getByText("Download manually")).toBeVisible();
		await expect.element(screen.getByTestId("enroll-install-opencode")).toBeVisible();
		expect(screen.getByRole("option", { name: "goose" }).elements()).toHaveLength(1);
	});

	it("a goose choice never leaks into the Docker command: it is reset to opencode, and stays so on the way back", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		await screen.getByTestId("enroll-engine").selectOptions("goose");
		expect(command(screen)).toContain("--engine goose");

		await chooseDocker(screen);
		expect(command(screen)).not.toContain("--engine");
		expect(command(screen)).toBe(dockerCommand({ billToDefault: true }));
		await expect.element(screen.getByTestId("enroll-engine")).toHaveValue("opencode");

		await chooseNative(screen);
		await expect.element(screen.getByTestId("enroll-engine")).toHaveValue("opencode");
		expect(command(screen)).toBe(PLAIN);
	});

	it("Mistral Vibe is offered on the computer, prints --engine vibe and the Vibe install line, and never reaches Docker", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		expect(screen.getByRole("option", { name: "Mistral Vibe" }).elements()).toHaveLength(1);
		await screen.getByTestId("enroll-engine").selectOptions("vibe");
		expect(command(screen)).toContain("install.sh' | sh -s -- --engine vibe &&");
		expect(policyPart(screen)).toBe("--engine vibe --default-group");
		await chooseDocker(screen);
		expect(command(screen)).not.toContain("--engine");
		expect(screen.getByRole("option", { name: "Mistral Vibe" }).elements()).toHaveLength(0);
		await chooseNative(screen);
		await expect.element(screen.getByTestId("enroll-engine")).toHaveValue("opencode");
		await screen.getByTestId("enroll-engine").selectOptions("opencode");
		expect(command(screen)).toBe(PLAIN);
	});

	it("Install opencode ticked on the computer adds nothing in Docker", async () => {
		const screen = await mount();
		await screen.getByTestId("enroll-install-opencode").click();
		expect(command(screen)).toContain("--with-opencode");
		await chooseDocker(screen);
		expect(command(screen)).not.toContain("--with-opencode");
		expect(command(screen)).toBe(dockerCommand({ billToDefault: true }));
	});

	it("the computer name: shown only in Docker, 'sandbox' to start with, cleaned into --hostname", async () => {
		const screen = await mount();
		await chooseDocker(screen);
		const name = screen.getByTestId("pair-docker-name");
		await expect.element(name).toHaveValue("sandbox");
		await name.fill("My Build_Box 2");
		expect(command(screen)).toContain("--hostname my-build-box-2 \\\n");
		expect(command(screen)).toBe(dockerCommand({ billToDefault: true, name: "my-build-box-2" }));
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
		expect(command(screen)).toBe(dockerCommand({ billToDefault: true }));
		expect(command(screen)).toContain("-v galopin-sandbox:/home/galopin");
		await expect
			.element(screen.getByTestId("pair-docker-keep-note"))
			.toMatchTextContent("run the same command without start and the flags");

		await keep.click();
		await expect.element(keep).not.toBeChecked();
		expect(command(screen)).toBe(dockerCommand({ billToDefault: true, keepPairing: false }));
		expect(command(screen)).not.toContain("-v galopin-");
		expect(screen.getByTestId("pair-docker-keep-note").elements()).toHaveLength(0);

		await keep.click();
		expect(command(screen)).toBe(dockerCommand({ billToDefault: true }));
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

	it("the policy flags are the same in both modes, whatever is chosen", async () => {
		const screen = await mount();
		await openAdvanced(screen);
		await screen.getByTestId("enroll-allow-project-config").click();
		await screen.getByTestId("enroll-allow-command-shell").click();
		await screen.getByTestId("enroll-no-files").click();
		await screen.getByTestId("enroll-bill-to-default").click();
		await screen.getByTestId("enroll-max-terminals").fill("3");
		const list = screen.getByTestId("enroll-workspace-roots");
		await list.getByRole("button", { name: "Add" }).click();
		await list.getByRole("textbox", { name: "Workspace folders. 1" }).fill("/workspace/my app");
		const native = policyPart(screen);
		expect(native).toBe(
			"--max-terminals 3 --allow-project-config --no-command-shell --workspace-root '/workspace/my app' --no-files"
		);

		await chooseDocker(screen);
		expect(policyPart(screen)).toBe(native);
		// The controls keep what was chosen, so a flag turned off in Docker goes too.
		await expect.element(screen.getByTestId("enroll-no-files")).toBeChecked();
		await screen.getByTestId("enroll-no-files").click();
		expect(policyPart(screen)).not.toContain("--no-files");

		await chooseNative(screen);
		expect(policyPart(screen)).not.toContain("--no-files");
		expect(policyPart(screen)).toContain("--allow-project-config");
		await screen.getByTestId("enroll-no-files").click();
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
