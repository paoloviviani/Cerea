# Cloud environments

!!! info "For operators"

    A user's own hosted coding agent in a gVisor container on your server. Off by default. It uses the
    same manager as [server sandboxes](sandboxes.md), with its own switch, address and token.

A cloud environment is galopin with opencode, git, node, uv and a headless Chromium with Playwright,
running in a container started for **one user**, with its home on its own volume. It appears in the
[Agents panel](agents-panel.md) as one more computer, with the same approvals. A user may have several (3
by default). Agents can use Playwright directly (`require("playwright")`, `npx playwright screenshot`).
Browsing from the chat needs a browser on the user's own computer
([Letting Cerea use a browser](browser-use.md)).

## Requirements

- **gVisor (`runsc`)** registered with Docker on the host that runs them ([Install gVisor](sandboxes.md#install-gvisor)).
  There is no `runc` fallback: `SANDBOX_ALLOW_RUNC` does not apply.
- **Docker 28.0 or newer**, for [network isolation](#network-isolation). `./configure` leaves cloud
  environments off on an older Docker.
- A gateway: environments reach the models through it, with the user's own sign-in.

## Turn them on

```sh
./configure --cloud-environments local     # on this host
./configure --cloud-egress-allow starter   # optional: npm, PyPI and GitHub
docker compose up -d
./configure --check
```

To let them reach your own list instead:

```sh
./configure --cloud-egress-allow registry.npmjs.org,pypi.org,files.pythonhosted.org,github.com
```

`./configure --cloud-environments off` turns them off.

## Where they run

The manager serves two classes, each switched on its own: code execution and cloud environments. The
chat has `SANDBOX` (with `SANDBOX_MANAGER_URL` and `_TOKEN`) and `CLOUD_ENVIRONMENTS` (with
`CLOUD_MANAGER_URL` and `_TOKEN`). Naming the same manager twice gives one instance.

| Layout                   | Chat host                                                                                                              | Manager host                                                                    |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Both here                | `--sandbox local --cloud-environments local`                                                                           | none                                                                            |
| Both on one other host   | `--sandbox remote --sandbox-url U --sandbox-token-env T --cloud-environments remote --cloud-url U --cloud-token-env T` | `kit/sandbox/configure --cloud-environments on --cloud-egress-always HOST:PORT` |
| Each on its own host     | e.g. `--sandbox local --cloud-environments remote --cloud-url U2 --cloud-token-env T2`                                 | `kit/sandbox/configure --cloud-host --cloud-egress-always HOST:PORT`            |
| Cloud environments alone | `--cloud-environments local` or `remote`                                                                               | as above                                                                        |

`SANDBOX_MACHINES_ENABLED` is the manager's own switch (`./configure` sets it for `local`; on a
standalone host use `--cloud-environments on|off`). The chat does not read it: an install that only set
`SANDBOX_MACHINES_ENABLED=true` has cloud environments off until you run
`./configure --cloud-environments local`. An incomplete setting is treated as off.

## Cloud environments on another host

Use a separate host when the containers should not share one with the chat. A hosted container reaches
only Cerea, the gateway and the hosts you allow, so **the chat's public address is the only way back**:
containers are told `CLOUD_ENV_CEREA_URL` (your origin) and `CLOUD_ENV_GATEWAY_URL` (your origin plus
`/v1`, behind the same proxy; the gateway's own port stays on loopback).

```sh
# on the cloud host (runsc registered, Docker 28+)
git clone https://github.com/paoloviviani/Cerea && cd Cerea/kit/sandbox     # or ./get-kit.sh
./configure --cloud-host --cloud-egress-always chat.example.org:443   # add --cloud-egress-allow starter for npm, PyPI, GitHub
./configure --check
docker compose up -d

# on the chat host: the command ./configure printed (the token is shown once)
CLOUD_MANAGER_TOKEN=... ./configure --cloud-environments remote --cloud-url https://cloud.example.org --cloud-token-env CLOUD_MANAGER_TOKEN
docker compose up -d
./configure --check
```

- `--cloud-host` asks for `--cloud-egress-always` (and refuses without it when not on a terminal). It
  requires `runsc`.
- `./configure --check` there checks that `SANDBOX_EGRESS_ALWAYS` is a public `host:port`, that
  `SANDBOX_EGRESS_IP` is inside `SANDBOX_MACHINES_SUBNET`, that the subnet clashes with no Docker network,
  and warns if the environments could need more memory than the host has.
- On the chat host, `--check` refuses `remote` while `CLOUD_ENV_CEREA_URL` or `CLOUD_ENV_GATEWAY_URL` is a
  name only the compose network resolves (`chat`, `gateway`, `localhost`).
- A private address is allowed in `SANDBOX_EGRESS_ALWAYS` (the deployment is often on the same network),
  unlike in the allow-list.

!!! warning "Protect the manager"

    It has no TLS of its own and its token is a bearer secret. Follow
    [A separate sandbox host](sandboxes.md#a-separate-sandbox-host): a TLS proxy in front, or a private
    address, never an untrusted network without TLS.

## What the container can reach

The container's only network is an internal one with no route out, shared with `sandbox-egress`, a proxy
that denies by default. It always allows Cerea and the gateway. Everything else is what you list in
`SANDBOX_EGRESS_ALLOW` (`--cloud-egress-allow`).

- **Empty by default**: nobody can install packages or clone until you list hosts.
- `starter` adds `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`, `github.com`,
  `codeload.github.com` and `objects.githubusercontent.com`.
- An entry without a port allows 443 and 80. `*.example.org` allows subdomains. A listed name that
  resolves to a private address is refused.
- A public range is a CIDR entry, in the form `203.0.113.0/25`, `203.0.113.0/25:5432` or
  `[2001:db8:1::]/48` (example ranges, which are refused: put your own), matched
  on the resolved address. It must be public throughout, no wider than /16 (IPv4) or /32 (IPv6), and
  written as its network address. With a range listed, the proxy resolves any name a container asks for on
  that port, so a name can reach your DNS even when refused.
- Every decision is logged (destination, never a path).

!!! warning "Anything you allow is a place the agent can send data"

    Keep the list short.

### Reaching services from a cloud environment

List a service **with its port** when it is not 443 or 80: `github.com:22` for git over SSH,
`db.example.org:5432` for a database.

- **HTTP and HTTPS tools** (curl, git, npm, pip, uv, gh, Node) follow `HTTP_PROXY`, `HTTPS_PROXY` and
  `ALL_PROXY`, which every process has. `NO_PROXY` is empty.
- **ssh and git over ssh** go through the proxy by themselves. A refused host says so. A user's own
  `~/.ssh/config` is read first and can bypass the tunnel.
- **Other TCP tools:** run them under `proxychains4`. Static binaries (many Go programs) ignore it: give
  them the proxy variables, or tunnel with `nc -X connect -x PROXY:PORT`.
- **No UDP, no ICMP:** `ping`, arbitrary DNS lookups and QUIC do not work.

## Network isolation

A cloud environment cannot reach the host it runs on. An ordinary Docker network gives the host an address
on it, so a container could connect to what the host listens on (SSH, a database). The machines network is
created with Docker's `isolated` gateway mode, which gives the bridge no address: the only thing a
container can reach is the egress proxy.

- **Docker 28.0 or newer is required.** An older daemon ignores the option and leaves the host reachable.
  `./configure` leaves cloud environments off and `--check` reports an error. Code execution is unaffected.
- **`./configure --check` looks at the live network:** internal, isolated, and no IPv4 address on the
  bridge.
- **The manager checks too.** Without the isolated option (or if it cannot read the network) it refuses to
  create or start environments (`network_not_isolated`), leaving running ones alone. `/v1/health` reports
  `network_isolated` and `network_check`. Users are told the server cannot run hosted environments safely.
  After recreating the network, allow 30 seconds.

### Upgrading a network that is not isolated

Docker cannot change an existing network's options, and will not remove one with containers on it. An
install with cloud environments from before 0.72 recreates it once.

**On the chat host** (the all-in-one kit):

```sh
./configure --check     # says whether this is needed, with your network's name
docker rm -f $(docker ps -q --filter network=cerea_sandbox-machines --filter label=cerea.sandbox.kind=machine)
docker compose rm -sf sandbox-egress
docker compose up -d    # creates the network again, isolated
./configure --check
```

**On a standalone sandbox host**, in `kit/sandbox`:

```sh
./configure --recreate-machines-network   # removes the environments' containers on it and the egress proxy
docker compose pull && docker compose up -d
./configure --check
```

Users' files stay on their volumes; **Start** brings each environment back. Do not run `docker compose up -d`
first while a container is on the old network: it stops the proxy and fails to remove the network. If you
did, run the removals above. With no environment running, skip the `docker rm` line. The network name is
`COMPOSE_PROJECT_NAME` plus `_sandbox-machines` (`cerea-sandbox_sandbox-machines` on a standalone host).
`sh get-kit.sh --upgrade` prints these steps when you upgrade across 0.72.

## Limits

| Variable                       | Per environment         | Default |
| ------------------------------ | ----------------------- | ------- |
| `SANDBOX_MACHINE_MEMORY_MB`    | Memory                  | 4096    |
| `SANDBOX_MACHINE_CPUS`         | CPUs                    | 2       |
| `SANDBOX_MACHINE_PIDS`         | Processes               | 1024    |
| `SANDBOX_MACHINE_SHM_MB`       | Shared memory (browser) | 512     |
| `SANDBOX_MACHINE_DISK_MB`      | Home volume             | 10240   |
| `SANDBOX_MACHINE_IDLE_MINUTES` | Idle before stop        | 60      |
| `SANDBOX_MACHINES_PER_USER`    | Environments per user   | 3       |
| `SANDBOX_MACHINES_MAX`         | Environments in all     | 20      |

- The chat applies `SANDBOX_MACHINES_PER_USER` too. With the manager on another host, set the same value on
  both.
- **The disk limit is soft.** A local Docker volume has no hard size: usage is reported and a start is
  refused above the limit.
- Budget about the memory limit times the environments running at once.
- **Idle** means no galopin activity (a prompt, command, terminal or running turn). An open browser tab
  does not count. The volume stays, and **Start** brings it back.
- `./configure --cloud-per-user N` sets the per-user limit.

## Secrets and deletion

- **No user secret enters a container.** Cerea gives it a one-time code (ten minutes, one use) that becomes
  an environment credential. It never holds an identity-provider token, password or session cookie. It
  reaches the gateway with short-lived tokens from the user's background sign-in, so a user whose sign-in
  ran out must sign in again.
- **Delete is final:** the container, the volume, the credential and the pairing go. Deleting a user's
  account does the same for all of theirs.

!!! note "If the manager cannot be reached"

    Deleting or merging an account removes its containers and volumes even while cloud environments are
    switched off in the chat. If the manager does not answer, or `CLOUD_ENVIRONMENTS` is off, the chat
    remembers them and removes them once it can reach the manager again. Until then they stay on the
    manager's host.

## Turning them off

- **Administrator:** `PUT /api/v2/admin/cloud-environments` with `{"enabled": false}` (needs
  `ENABLE_CONFIG_MANAGER=true`). No new environments or starts; the panel shows existing ones as stopped,
  though one already running keeps running until stopped or idle. Owners can still delete them.
- **Operator:** `CLOUD_ENVIRONMENTS` (and the manager's `SANDBOX_MACHINES_ENABLED`) is the outer switch.
- **Per group:** the gateway's `code_agents` capability decides who may use coding agents, cloud
  environments included.

The manager's audit log (`/var/lib/sandbox/audit.jsonl`) records every create, start, stop, delete and idle
stop with the owner. See [The audit log grows](sandboxes.md#the-audit-log-grows).

## Keeping the image current

An environment runs the image the manager is set to (`SANDBOX_MACHINE_IMAGE`; by default
`galopin-hosted` of the manager host's Cerea version). Users cannot change it: **Stop** then **Start**
makes the container from the current image, on the same files. Upgrade the sandbox host with the chat
(run `sh get-kit.sh --upgrade` in its `kit` folder, or update your clone, then
`docker compose pull && docker compose up -d` in `kit/sandbox`).

- **Users** see "A newer environment image is available" with **Restart to update** only when restarting
  would help.
- **Administrators** see the sandbox row amber on the **Services** page, naming both galopin versions.
- **On the sandbox host**, `./configure --check` prints the image and its galopin version.

An image pinned by digest or a moving tag has no version label, so nothing is flagged.

## Using them

Where cloud environments are on for a user, **Cloud** appears beside **Pair** under **Computers** in the
sidebar, and **New cloud environment** on the Computers page (**Create cloud environment** while they
have no computer). At the limit, pressing it says so.

- While it is being created (creating, starting, pairing, ready), **Stop** and **Delete** are unavailable. If
  it never comes up they work again after ten to fifteen minutes, and a failed one can always be deleted.
- Once ready: **Stop**, **Start**, **Rename** and **Delete cloud environment** from its menu.
- A new one has one workspace, `/home/galopin/workspace`, and terminals open `bash`.
- Its row shows whether it is running, stopped or failed, and its disk use.
