# Server sandboxes

!!! info "For administrators who want model-written code to run on the server"

    Server sandboxes run code in isolated containers on a host you control, instead of in
    the user's browser. They are **off by default**. This page is the operator's view: how
    to switch them on, what they cost, and what protects the host. The design is in
    ADR 0115.

!!! note "What runs on it today"

    The model's `execute_code` tool can run in a server sandbox (below). Python code blocks in the
    chat still run in the user's browser (Pyodide), whatever you set here. Hosted agent machines,
    "cloud environments", are built on the same manager and are off by default: see
    [Cloud environments](#cloud-environments) below.

## Run `execute_code` on the server

Two settings, both off by default: the sandboxes themselves (`SANDBOX`, below) and where the
model's code runs (`CHAT_CODE_EXECUTION`).

```sh
./configure --sandbox local --code-execution server
docker compose up -d
```

`--code-execution browser|server|off` sets `CHAT_CODE_EXECUTION`. `server` needs `SANDBOX` to be
`local` or `remote`; with `SANDBOX=off`, or while the manager is not answering, the chat runs the
tool in the browser instead, **automatically**, and logs it (`[code-execution] ... code runs in the
person's browser`, once when it starts and again when it recovers). The chat comes up a little before a
local manager on some starts: it then keeps asking the manager in the background (1 s, 2 s, 4 s, up to
every 30 s, for five minutes) and switches to the server the moment it answers, logging
`[sandbox] the manager is answering now`, with no request and no restart needed. At start it logs
`waiting for the sandbox manager` first and the decision once the first answer is in. The kit's chat
service is also started after a local manager's container (not gated on its health). A call whose sandbox cannot be
leased is handed to the browser too, before any code has run. After the code has started there is
no fallback: a failure is reported as the run's error.

The model sees the same `execute_code` tool, with the same argument and the same result format.
What differs is the engine, which the tool's description says:

- **Preinstalled stack, no network.** Python 3.13 with numpy, pandas, scipy, scikit-learn,
  matplotlib, seaborn, sympy, Pillow, lxml, python-docx, openpyxl, XlsxWriter, python-pptx, pypdf and
  reportlab (the image `cerea-sandbox-python`, versions pinned in `sandbox/exec-image/requirements.txt`).
  Nothing can be installed or downloaded.
- **State lasts.** One sandbox per conversation: variables, imports and files stay between calls.
  The manager releases it after about twenty idle minutes (`SANDBOX_IDLE_SECONDS`); the next call
  makes a new one, and the result tells the model its earlier state is gone.
- **Files in.** The conversation's attachments are copied to `/mnt/data/<name>` on demand, by the same
  plan as the browser (same names, the extracted text beside each file as `<name>.md`, the same size
  caps). A file a privacy rule withheld is never copied: it is neither planned nor readable. This includes an image the gateway refused for vision under a
  privacy rule. Its owner can still save it with the file card's "Download (withheld)" button, a
  one-time link the sandbox cannot reach.
  Files the document tools produced are not copied yet.
- **Reading a big file back.** A run's stdout is cut at 8,000 characters, the same as the browser's; the
  cut says how many characters there are in total and suggests slices (`print(text[6000:12000])`).
  To send a file to a connector the model does not read it back at all: it passes a
  `{"$file": "<name>"}` reference (see [Sending a file to a connector](connectors.md#sending-a-file-to-a-connector)).
- **Files out.** Files the code writes under `/mnt/output/` come back as the conversation's files and
  show as download cards, kept as long as any deliverable (`CHAT_FILE_RETENTION_DAYS`). At most 20 files
  and 8 MB each per run; a figure drawn with matplotlib is saved as `figure-N.png` for the model, as in the browser.
  An image the code saves is shown to the user, not to the model: when the model can see images it
  has the `view_image` tool (the file at `/mnt/output/<name>` or `/mnt/data/<name>`, with an optional
  `crop` and `rotate`) to look at it, for example to zoom into a region of a photographed page.
- **Rich output.** Results come back as text, like the browser's: a DataFrame prints as a table. (A
  full Jupyter kernel, with inline HTML tables and widgets, is not used: the exec daemon in the image,
  `sandbox/exec-image/execd.py`, is a small standard-library program that keeps one interpreter and
  returns `stdout`, `stderr`, the last value, the error and the files. It is the seam to swap if
  inline HTML is ever wanted.)
- **A run that cannot be stopped.** The daemon stops a run at its limit and replaces its interpreter
  (nothing survives, not even a changed module). A C call that holds the interpreter (a huge `sum(range(...))`)
  defeats the daemon's own timers, so the client in the sandbox gives up after the limit plus a grace and kills
  the daemon's process group; the chat then releases that sandbox, and the next call gets a fresh one and the
  model is told its state is gone.
- **Fallback is told.** When a call runs in the browser because a sandbox could not be leased (the limits below,
  or the manager down), the model's result says so. A scheduled run, which has no browser to fall back to,
  fails with an "unavailable" result instead.
- **Limits.** One run is stopped after the configured limit (`CHAT_CODE_RUN_TIMEOUT_SECONDS`, 60 s by
  default); a stopped run restarts the interpreter and the model is told. Memory, CPU, processes, workspace
  and the other limits are the sandbox's (see [Sizing](#sizing)); one sandbox is leased per conversation,
  so `SANDBOX_MAX_LEASES_PER_OWNER` is also the number of conversations a user can run code in at once.

**What users see.** The same code card as before: it shows "Running code" while the sandbox works (no
"keep this page open" hint, because nothing runs in their page), then the output and the file cards. A
turn does not need the page to stay open, and a scheduled run can use the tool.

The sandbox lease is kept in the chat process's memory. With several chat replicas, a conversation's
next call may land on another one, which leases a second sandbox; the first is released by the idle
timeout. Run a single replica, or accept the extra start-up.

## The switch

One setting, `SANDBOX`, in `.env`. `./configure` writes the rest.

| `SANDBOX`       | What runs                                                                 | You give                                                        |
| --------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `off` (default) | nothing                                                                   | nothing                                                         |
| `local`         | the manager and the socket proxy, in this compose (the `sandbox` profile) | nothing: `./configure` mints the token and fills in the address |
| `remote`        | nothing here; the manager runs on another host                            | its URL and token                                               |

```sh
./configure --sandbox local
./configure --sandbox remote --sandbox-url https://sandbox.example.org --sandbox-token-env SANDBOX_MANAGER_TOKEN
./configure --sandbox off
docker compose up -d
```

- `local` adds the `sandbox` profile to `COMPOSE_PROFILES`, sets
  `SANDBOX_MANAGER_URL=http://sandbox-manager:8080` and mints `SANDBOX_MANAGER_TOKEN`.
- `remote` removes the profile and stores the URL and token you give. The token comes from an
  environment variable, never from the command line (which other users can read).
- `off` removes the profile, the URL and the token.
- **`local` needs gVisor.** `./configure` asks Docker (`docker info`) whether the `runsc`
  runtime is registered. If it is not, it says so, leaves `SANDBOX=off` and carries on with the
  rest of your answers. It never changes the Docker daemon's configuration.

The chat reads `SANDBOX`, `SANDBOX_MANAGER_URL` and `SANDBOX_MANAGER_TOKEN`, and reaches the
manager by that address and token alone, never by assuming a service name. A mix of the three
(`SANDBOX=local` without a token, `SANDBOX=off` with a URL, the profile on while `remote`) is
reported as an error by `./configure --check` and as a warning in the chat's log at start; the
chat treats it as off. It is never half on. At start the chat logs one line: `[sandbox] off`, or
`[sandbox] manager healthy` with the runtime, or a warning that the configured manager does not
answer.

`CHAT_CODE_EXECUTION` stays a separate setting (above). With `SANDBOX=off` it is forced to the
browser.

## Install gVisor

On the host that will run the sandboxes (the chat host for `local`, the sandbox host for
`remote`). This restarts Docker, so plan it; the kit's scripts never do it for you.

```sh
# Install runsc from https://gvisor.dev/docs/user_guide/install/ (apt repository or release binary), then:
sudo runsc install        # registers the runtime in /etc/docker/daemon.json
sudo systemctl restart docker
docker info --format '{{json .Runtimes}}'    # must list runsc
docker run --rm --runtime=runsc hello-world
```

Rootless Docker, Docker Desktop and some hosted container platforms do not support custom
runtimes; use a Linux host with the standard Docker Engine.

For development and tests only, `SANDBOX_RUNTIME=runc` with `SANDBOX_ALLOW_RUNC=true` runs the
sandboxes with the host's own kernel and no gVisor in between. The manager logs a warning at
every start. Never use it for real users.

## A separate sandbox host

Run the sandboxes on their own machine when they should not share a host with the chat: more
CPU, or a different trust zone. `kit/sandbox/` has a standalone compose with its own
`.env.example`.

```sh
# on the sandbox host
git clone https://github.com/paoloviviani/Cerea && cd Cerea/kit/sandbox     # or ./get-kit.sh
./configure                  # writes kit/sandbox/.env, mints the token, prints the command for the chat host
./configure --check          # token, runsc, bind address, egress, image pins
docker compose up -d

# on the chat host: the command ./configure printed (the token is shown once)
SANDBOX_MANAGER_TOKEN=... ./configure --sandbox remote --sandbox-url https://sandbox.example.org --sandbox-token-env SANDBOX_MANAGER_TOKEN
```

`kit/sandbox/configure` is `../configure --sandbox-host`: the same tool in a second mode that works on
`kit/sandbox/.env` (created from `.env.example`, mode 0600) and never touches the full stack's `kit/.env`, Docker or
`daemon.json`. It keeps what you set and the token on a re-run. It reads no token from the command line.
`kit/sandbox/configure --help` lists only the options below; the deployment's own (origin, preset, IdP, ...) are refused there by name.

| Option                                | Sets                                                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `--exec on\|off`                      | `SANDBOX_EXEC_ENABLED`: code execution (on unless `off`)                                                      |
| `--cloud-environments on\|off`        | `SANDBOX_MACHINES_ENABLED`: cloud environments (needs `runsc` and `--cloud-egress-always`)                    |
| `--cloud-host`                        | the preset: code execution off, cloud environments on (see below)                                             |
| `--bind ADDR`, `--port N`             | `SANDBOX_BIND`, `SANDBOX_PORT` (default `127.0.0.1:8080`)                                                     |
| `--docker-gid N`                      | `SANDBOX_DOCKER_GID` (default: read from the Docker socket)                                                   |
| `--cloud-egress-always HOST:PORT,...` | `SANDBOX_EGRESS_ALWAYS`: the chat and the gateway as seen from this host                                      |
| `--cloud-egress-allow HOSTS\|starter` | `SANDBOX_EGRESS_ALLOW`: registries and git hosts, as on the chat host                                         |
| `--cloud-per-user N`                  | `SANDBOX_MACHINES_PER_USER`                                                                                   |
| `--rotate-token`                      | mint a new token (shown once; tell every chat host pointing here)                                             |
| `--check`                             | what is wrong, all at once: token, both classes off, egress, `runsc`, a public bind, subnet clash, image pins |

The token is minted (32 random bytes) the first time and printed once with the exact command for the chat host.
Without `runsc` registered, cloud environments stay off (code execution may use `runc` only with the existing
development-only flags, which `./configure` never sets).

The manager listens on `SANDBOX_BIND:SANDBOX_PORT` (default `127.0.0.1:8080`). It has no TLS of
its own and the token is a bearer secret, so either put a TLS reverse proxy in front of it on
the same host:

```
sandbox.example.org {
    reverse_proxy 127.0.0.1:8080
}
```

or bind it to a private address (a VPN or LAN interface) and use `http://` there; `./configure`
notes plain http. Every call but `GET /v1/health` needs the token, in the kit and standalone alike.
The socket proxy never publishes a port.

**A self-signed certificate.** When the proxy in front of the manager has a certificate the chat cannot verify
(a private CA, `tls internal`), you can tell the chat to accept it for that one connection:
`./configure --sandbox-tls-insecure on` (`SANDBOX_MANAGER_TLS_INSECURE=true`), and
`--cloud-tls-insecure on` (`CLOUD_MANAGER_TLS_INSECURE=true`) for the cloud environments manager. It applies only to
`--sandbox remote` / `--cloud-environments remote` with an `https://` address, only to the chat's calls to that
manager (never the containers' calls to Cerea and the gateway, nor any other outbound call; the process's TLS
settings are untouched), and is read from the environment only. The chat logs a warning at every start and
`./configure --check` warns while it is on. **It only stops the connection from being refused: it does not protect
the token from anyone who can intercept that network** (the manager's bearer token can be read and replayed). A
certificate the chat can verify (a public one, or your CA added to the chat), or plain `http://` on a trusted
private network, is the better answer.

The same standalone kit can host [cloud environments](#cloud-environments-on-another-host), alone or beside code
execution (`./configure --cloud-host`, or `--cloud-environments on`): `SANDBOX_EXEC_ENABLED=false` (`--exec off`) turns code execution off on that instance (a lease request then answers
`403 exec_disabled`; `/v1/health` reports `exec`), `SANDBOX_MACHINES_ENABLED=true` turns cloud environments on.

## How the host is protected

- **The Docker socket is mounted by one service.** The socket proxy has it; the manager and
  the chat never do. The proxy allows only the calls the manager makes (create, start, remove,
  inspect, stats, exec, and pulling the one allow-listed image), refuses every other Docker
  endpoint, and on every call for a container checks that it carries the manager's labels
  (`cerea.sandbox=1` and this project's `cerea.sandbox.instance`). It also re-checks each
  create request, so even a buggy or compromised manager cannot ask for a privileged
  container, a host mount, a network, a capability, a root user, another image or another runtime.
- **The manager refuses to act on a container without the label.** It checks before every
  command, file transfer and removal. On start it removes the labelled containers a previous
  run left behind (and only this project's).
- **Each sandbox is its own container**: the `runsc` runtime, a non-root user, a read-only root
  file system, a small RAM-backed workspace, no host mounts, all capabilities dropped,
  `no-new-privileges`, no swap, memory, CPU and process limits, and **no network at all**.
- **A lease is its own container.** One lease cannot see another's files; a lease id is random,
  and the chat also sends the owner so a mismatched owner gets "no such lease". File paths are
  normalised under `/workspace`: `..` is refused, and a symlink out of the workspace is refused.
  Command output and file sizes are bounded; a command that outlives its time limit has its
  sandbox destroyed.
- **The manager and the socket proxy are boxed too**: read-only root, no capabilities, limits,
  on internal networks (`sandbox-docker` holds the manager and the proxy alone; `sandbox-api`
  the manager and the chat).
- **Audit log.** Every lease, command, file transfer, release and denial is one JSON line,
  with OCSF-style fields (`time`, `activity`, `status`, `actor`, `lease`, `owner`) on the
  manager's output and appended to `/var/lib/sandbox/audit.jsonl` (the `sandbox-audit` volume).
  It holds sizes, counts and a short hash of a command, never the command, a file name or any content.
- **No secret is ever put inside a sandbox.**
- **The chat reads the three `SANDBOX*` settings from its environment only**, never from the
  administration config store, so a saved setting cannot repoint it at another manager.

### The audit log grows

`/var/lib/sandbox/audit.jsonl` is append-only and the manager never rotates or trims it: a busy
deployment adds a line per call. Rotate it from the host, for example with `logrotate` on the
volume's path (`docker volume inspect <project>_sandbox-audit`) using `copytruncate`, or ship the manager's output (which carries the same lines, prefixed `audit `) to your log system. Keep what your policy requires before you delete anything.

## Sizing

Everything below is a variable in `.env` (see `.env.example`); an empty one means the default.

**Per sandbox**: a default, and a maximum a request may not pass (a request above the maximum is refused with
`limit_exceeds_maximum`, never silently reduced).

| Limit                                                            | Variable                        | Default | Maximum |
| ---------------------------------------------------------------- | ------------------------------- | ------- | ------- |
| Memory                                                           | `SANDBOX_EXEC_MEMORY_MB`        | 1024 MB | 2048 MB |
| CPUs                                                             | `SANDBOX_EXEC_CPUS`             | 1       | 2       |
| Processes                                                        | `SANDBOX_EXEC_PIDS`             | 256     | 1024    |
| Workspace (a RAM-backed tmpfs: it counts against memory)         | `SANDBOX_EXEC_WORKSPACE_MB`     | 256 MB  | 1024 MB |
| Wall time of one call                                            | `SANDBOX_EXEC_TIMEOUT_SECONDS`  | 30 s    | 300 s   |
| Output of one call (more is cut, the call is marked `truncated`) | `SANDBOX_EXEC_MAX_OUTPUT_BYTES` | 256 KiB | 1 MiB   |
| A file put or got                                                | `SANDBOX_MAX_FILE_BYTES`        | 8 MiB   |         |
| Idle before release                                              | `SANDBOX_IDLE_SECONDS`          | 20 min  | 60 min  |
| Lifetime, however busy                                           | `SANDBOX_MAX_LIFETIME_SECONDS`  | 4 h     |         |

(Each maximum has its own `SANDBOX_EXEC_MAX_*` variable.)

**Totals**:

| Limit                                                                             | Variable                       | Default                       |
| --------------------------------------------------------------------------------- | ------------------------------ | ----------------------------- |
| Concurrent sandboxes overall                                                      | `SANDBOX_MAX_LEASES`           | 8                             |
| Concurrent sandboxes per user                                                     | `SANDBOX_MAX_LEASES_PER_OWNER` | 3                             |
| Requests the manager handles at once (more get `503 busy`, before a body is read) | `SANDBOX_MAX_INFLIGHT`         | 16                            |
| File transfers in flight (a subset of the above)                                  | `SANDBOX_MAX_FILE_TRANSFERS`   | 4                             |
| Warm pool (pristine sandboxes kept ready)                                         | `SANDBOX_WARM_POOL_SIZE`       | 0 (reserved; ignored for now) |

A request over a total gets `429 quota_exceeded`. A CPU and memory total over all sandboxes is in [A shared budget](#a-shared-budget).

**The services**: the manager is capped at 512 MB, 0.5 CPU and 128 processes
(`SANDBOX_MANAGER_MEM_LIMIT`, `_CPUS`, `_PIDS`); the socket proxy at 128 MB, 0.25 CPU and 64
processes (`SANDBOX_PROXY_*`).

**Why the manager gets 512 MB.** It buffers what it moves: a call's output is held as bytes, as a
string, and again as JSON (a binary-looking byte can become six characters of JSON), and a file
transfer holds its file several times over. The worst case is about

```
64 MB + (SANDBOX_MAX_INFLIGHT - SANDBOX_MAX_FILE_TRANSFERS) x 15 x SANDBOX_EXEC_MAX_OUTPUT_BYTES_CAP
      + SANDBOX_MAX_FILE_TRANSFERS x 4 x SANDBOX_MAX_FILE_BYTES
```

With the defaults that is 64 + 12 x 15 MiB x 1 + 4 x 4 x 8 MiB = about 370 MB. Raise any of the
three caps and raise `SANDBOX_MANAGER_MEM_LIMIT` with it; lower them and you may lower it. A request
past `SANDBOX_MAX_INFLIGHT` is refused before its body is read, so the worst case is a ceiling, not a hope.

**What N concurrent sandboxes cost.** The limits are caps, not reservations: a sandbox that runs
a small script uses far less than its cap. Plan for the worst case, with the defaults:

| Concurrent sandboxes  | Memory cap (plus about 0.65 GB for the two services) | CPU cap |
| --------------------- | ---------------------------------------------------- | ------- |
| 1                     | 1 GB                                                 | 1       |
| 2                     | 2 GB                                                 | 2       |
| 4                     | 4 GB                                                 | 4       |
| 8 (the default total) | 8 GB                                                 | 8       |

gVisor adds some memory and start-up time per sandbox beyond the cap's own use; measure on your
host. The default total of 8 wants a host with 8 to 16 GB to spare; on a 4 to 8 GB host shared with the rest of the stack set `SANDBOX_MAX_LEASES` to 3 or 4. On a dedicated sandbox host, raise `SANDBOX_MAX_LEASES` to what the memory table allows, and keep
the per-user limit low enough that one user cannot take them all.
Since a sandbox lives only while a conversation uses it (and for about twenty idle minutes after), a
deployment of N users rarely needs N sandboxes at once.

**Quotas with `execute_code` on the server.** Each conversation that runs code holds one sandbox. A user
can run code in `SANDBOX_MAX_LEASES_PER_OWNER` conversations at once (default 3); the whole deployment in
`SANDBOX_MAX_LEASES` (default 8). A call that needs a new sandbox when a limit is reached is not refused:
it runs in the browser, and the model is told so in the result. Raise the limits with the RAM table above,
or lower `SANDBOX_IDLE_SECONDS` so idle sandboxes free their share sooner.

## A shared budget

Per-sandbox limits are caps, and by default eight sandboxes may each use theirs at once. To let
each sandbox burst (say to 1 CPU and 1 GB when it is alone) while all of them together stay inside a
total (say 1.5 CPU and 1.5 GB), set a total, a reservation per sandbox, and optionally a hard cap
that the kernel enforces.

| Setting                              | Meaning                                                                          | Default          |
| ------------------------------------ | -------------------------------------------------------------------------------- | ---------------- |
| `SANDBOX_TOTAL_MEMORY_MB`            | The most memory all sandboxes may reserve together                               | empty: no limit  |
| `SANDBOX_TOTAL_CPUS`                 | The most CPUs all sandboxes may reserve together (fractions work, such as `1.5`) | empty: no limit  |
| `SANDBOX_EXEC_MEMORY_RESERVATION_MB` | What one sandbox reserves (its soft memory limit)                                | its memory limit |
| `SANDBOX_EXEC_CPU_RESERVATION`       | What one sandbox reserves (its CPU weight, `cpus x 1024` shares)                 | its CPU limit    |
| `SANDBOX_EXEC_MEMORY_MB` / `_CPUS`   | The limit: the most one sandbox may use, alone                                   | 1024 MB / 1      |
| `SANDBOX_CGROUP_PARENT`              | A systemd slice that holds every sandbox under one hard cap                      | empty: no slice  |

**How they interact.**

- **Admission counts reservations.** A new sandbox is refused (`429 quota_exceeded`) when the reservations of
  the sandboxes that exist, plus its own, would pass either total. The chat then runs that call in the browser
  and tells the model the server sandboxes are busy. A sandbox still being created already holds its share.
- **A limit above the reservation is a burst.** Docker gets the reservation as `MemoryReservation` and
  `CpuShares`: when the host is short of memory or CPU, sandboxes are pushed back towards their reservation
  and share CPU in proportion to it. Alone, a sandbox may use its whole limit.
- **Reservations alone do not cap the sum.** Three sandboxes bursting at once can use three limits.
  Only the slice below is a hard cap on all of them together.
- **Checked at start-up** (the manager refuses to start otherwise): a reservation must not exceed its limit, and
  one sandbox's limit (and maximum) must not exceed the total. An unset maximum is lowered to the total for you.
- **When the cap is hit.** The kernel kills a process that passes the sandbox's memory limit, or the slice's.
  After a failed call the manager asks Docker whether the sandbox was OOM-killed or is no longer running. If so
  it answers `410` (`oom_killed` or `sandbox_gone`) and releases the lease at once, so its reservation is free;
  the chat says "the sandbox ran out of memory" and the next call gets a fresh sandbox with no earlier
  variables. When Docker cannot confirm it (the exec daemon died but the sandbox still runs), the model reads
  "the sandbox was killed (most likely it ran out of memory)" and the chat gives that sandbox back. If Docker
  cannot remove a released sandbox, its reservation stays counted until the manager's reaper removes it.
- **After a restart.** The manager removes the sandboxes of a previous run first and refuses new leases
  (`503 starting`, so the chat runs the call in the browser) until that has succeeded. While a container of the
  previous run cannot be removed, `/v1/health` says `"sweep": "blocked"` (`"pending"` before the first try,
  `"ok"` after) and the manager logs the reason, at most once a minute.
- **The proxy holds the maxima too.** It refuses a sandbox whose memory, CPUs or processes pass
  `SANDBOX_EXEC_MAX_MEMORY_MB`, `SANDBOX_EXEC_MAX_CPUS` or `SANDBOX_EXEC_MAX_PIDS` (the same variables, passed to
  both services), whole numbers only, and a request body that repeats a key or holds a number that is not finite.

**The hard cap: a systemd slice (once, on the Docker host).** Create the slice, then name it. Cerea never
creates it, and the sandbox proxy lets sandboxes join only this one slice:

```bash
sudo tee /etc/systemd/system/cerea-sandbox.slice >/dev/null <<'EOF'
[Slice]
CPUQuota=150%
MemoryMax=1536M
EOF
sudo systemctl daemon-reload
systemctl show -p MemoryMax,CPUQuotaPerSecUSec cerea-sandbox.slice   # check
```

Then set `SANDBOX_CGROUP_PARENT=cerea-sandbox.slice` in `.env` and `docker compose up -d`.

- **The name.** `name.slice` with letters, digits, `_`, `.` and `-`. A `-` in a systemd slice name means
  nesting: `cerea-sandbox.slice` lives inside `cerea.slice` (which systemd creates empty, with no cap, if you
  have not defined it), so cap `cerea-sandbox.slice` itself, as above. The manager, the proxy and
  `./configure` refuse `-.slice` (the root), systemd's own `system`, `user` and `machine` slices and anything
  under them (`user-1000.slice`), and a name with a leading, trailing or doubled `-`. The proxy also refuses a
  sandbox that names a different parent, or none.
- **Cgroup v2 is required** for the limits to work (`MemoryMax` is a v2 setting): `docker info --format
'{{.CgroupVersion}}'` must say `2`, the default on current distributions.
- **Docker must use the systemd cgroup driver** (`docker info --format '{{.CgroupDriver}}'` says `systemd`).
  With `cgroupfs`, the value names a cgroup directory instead of a slice: you create that cgroup by hand with
  the limits, or switch Docker to the systemd driver.
- **Checks are warnings.** `./configure --check` warns (it does not fail) when the slice is set but systemd
  does not know it, sets no cap, or Docker is on cgroup v1 or `cgroupfs`. It is a check on the host that runs
  `./configure`, not a runtime guard: the manager starts either way, and a slice that does not exist is created
  by systemd empty and caps nothing. The standalone sandbox host kit (`kit/sandbox/compose.yaml`) has no
  `./configure`, so nothing checks it there: run the `systemctl show` line above yourself.

**A small-box preset** (1.5 CPU and 1.5 GB for all sandboxes, each may burst to 1 CPU and 1 GB):

```
SANDBOX_TOTAL_CPUS=1.5
SANDBOX_TOTAL_MEMORY_MB=1536
SANDBOX_EXEC_CPUS=1
SANDBOX_EXEC_MEMORY_MB=1024
SANDBOX_EXEC_CPU_RESERVATION=0.5
SANDBOX_EXEC_MEMORY_RESERVATION_MB=512
SANDBOX_MAX_LEASES=3
SANDBOX_CGROUP_PARENT=cerea-sandbox.slice
```

Three sandboxes reserve 1.5 CPU and 1536 MB, so a fourth is refused. One alone may use 1 CPU and 1 GB.
The slice keeps all three, bursting, inside 1.5 CPU and 1.5 GB. Leave the memory the manager and proxy use
(about 0.65 GB) out of the host's budget.

**A dedicated VM** (for example a multipass VM that only runs the sandbox host): the VM's vCPUs and memory are
already the outer wall, so no slice is needed. Set the totals a little under them (leave about 1 GB for the
operating system, Docker and the two services) and keep `SANDBOX_CGROUP_PARENT` empty.

## The API (for the curious)

All calls but health send `Authorization: Bearer <token>` and **must** send `X-Sandbox-Owner`, the owner the lease was made for (on a create it must equal the `owner` in the body); a lease is only ever visible to its owner, so a leaked or guessed lease id is not enough. The
chat's typed client is `src/lib/server/sandbox/client.ts`.

| Call                                      |                                                                                                                                                                                                                                                                               |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/health`                          | no token; status, runtime, whether machines are enabled                                                                                                                                                                                                                       |
| `GET /v1/limits`                          | token, no owner; the per-sandbox defaults as plain numbers: `cpus`, `memoryMb`, `timeoutSeconds`, `maxLeases`, `maxLeasesPerOwner`. The chat reads it so the model can state its sandbox's real share (an older manager has no such route and the chat simply omits the line) |
| `POST /v1/leases`                         | `{kind: "exec", owner, conversation?, limits?}` returns the lease; `kind: "machine"` is refused (`403 machines_disabled`; `501` when `SANDBOX_MACHINES_ENABLED=true`, as hosted machines are not built)                                                                       |
| `GET /v1/leases/:id`                      | status, limits, usage                                                                                                                                                                                                                                                         |
| `DELETE /v1/leases/:id`                   | release                                                                                                                                                                                                                                                                       |
| `POST /v1/leases/:id/exec`                | `{cmd: [...]}` or `{command: "..."}`, plus `timeout_seconds`, `cwd`, `env`, `stdin`, `max_output_bytes`; returns `exit_code`, `stdout`, `stderr`, `truncated`, `timed_out`                                                                                                    |
| `PUT` / `GET /v1/leases/:id/files/<path>` | raw bytes, under `/workspace`                                                                                                                                                                                                                                                 |

## Troubleshooting

- **`./configure --sandbox local` says runsc is not registered.** Install it (above), or use a
  manager on another host with `--sandbox remote`.
- **The chat logs "the manager is configured but not reachable".** Check
  `docker compose ps sandbox-manager sandbox-socket-proxy` and the manager's logs; for `remote`, the URL,
  TLS and the token.
- **The manager logs `orphan sweep failed`.** The socket proxy was not ready or cannot read the
  Docker socket: check `SANDBOX_DOCKER_GID` against `stat -c %g /var/run/docker.sock`.
- **`503 sandbox_start_failed`.** Usually the runtime is not registered, or the image cannot be
  pulled by the Docker host. The audit log names the Docker error.

## Not built yet

The warm pool (the first call of a conversation pays for a start, a second or two with the image
already pulled; the first ever pays for the image pull) and staging files the document tools made;
hosted agent machines and the default-deny egress proxy they need (a later phase).

## Cloud environments

!!! info "A user's own hosted agent, in a gVisor container on your server"

    A cloud environment is galopin with opencode, git, node, uv and a headless browser, running in a
    container this host starts for **one user**, with its home on a volume of its own. A user may have
    several (3 by default). Each shows up in the Agents panel as one more computer, with the same approvals
    and Plan / Ask / Allow. It is **off by
    default**. The design, and what is left for later, are in ADR 0130 (class P of ADR 0115).

Cloud environments have **their own switch, manager address and token**, independent of code
execution (`--sandbox`): you can have either, both, on this host or on another.

```sh
./configure --cloud-environments local     # on this host (needs runsc and Docker 28 or newer); `on` is the old spelling
./configure --cloud-egress-allow registry.npmjs.org,pypi.org,files.pythonhosted.org,github.com   # optional
./configure --cloud-egress-allow starter   # or: npm, PyPI and GitHub in one word (off unless you ask)
docker compose up -d
./configure --check      # says whether runsc is registered and what is enabled
```

### Where they run

The sandbox manager is one component with two classes, each switched on its own: code execution
(`SANDBOX_EXEC_ENABLED`, on unless `false`) and cloud environments (`SANDBOX_MACHINES_ENABLED`, off unless
`true`). The chat has a setting for each (`SANDBOX` with `SANDBOX_MANAGER_URL` and `_TOKEN`; and
`CLOUD_ENVIRONMENTS` with `CLOUD_MANAGER_URL` and `_TOKEN`). When both name the same manager it is one
instance, never a duplicate. All of these work:

| Layout                              | Chat host                                                                                                              | Manager host(s)                                                                 |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Both on the chat host (one manager) | `--sandbox local --cloud-environments local`                                                                           | none: the `sandbox` profile runs one manager with both classes                  |
| Both on one other host              | `--sandbox remote --sandbox-url U --sandbox-token-env T --cloud-environments remote --cloud-url U --cloud-token-env T` | `kit/sandbox/configure --cloud-environments on --cloud-egress-always HOST:PORT` |
| Split: each class on its own host   | e.g. `--sandbox local --cloud-environments remote --cloud-url U2 --cloud-token-env T2`                                 | host 2: `kit/sandbox/configure --cloud-host --cloud-egress-always HOST:PORT`    |
| Cloud environments alone            | `--cloud-environments local` (the manager here runs with code execution off) or `remote`                               | as above                                                                        |
| Code execution alone                | `--sandbox local` or `remote`                                                                                          | as before (machines off)                                                        |

A standalone manager host has one of three roles, each one command in `kit/sandbox/`: **code execution only**
(`./configure`), **cloud environments only** (`./configure --cloud-host --cloud-egress-always HOST:PORT`) or
**both** (`./configure --cloud-environments on --cloud-egress-always HOST:PORT`).

`SANDBOX_MACHINES_ENABLED` is the **manager's** own switch (`./configure` sets it from
`CLOUD_ENVIRONMENTS=local`; on a standalone host `kit/sandbox/configure --cloud-environments on|off` sets it). The chat no longer reads it: if you turned
cloud environments on in 0.69.1 with `SANDBOX_MACHINES_ENABLED=true`, run `./configure --cloud-environments local`;
until then they are off, the chat logs one warning at start, and `./configure --check` reports an error. At start the chat logs `[cloud] off`, `[cloud] manager healthy` or a warning that
says what disagrees (a mixed or incomplete setting is treated as off, never half on).

### Cloud environments on another host

Run the manager for them on a machine of their own when the containers should not share a host with the
chat (more CPU, a different trust zone). A hosted container reaches only Cerea, the gateway and the hosts you
allow, through the egress proxy; with the host apart from the chat, **the chat's public address is the only
way back**: the containers are told `CLOUD_ENV_CEREA_URL` (your origin) and `CLOUD_ENV_GATEWAY_URL` (your origin
plus `/v1`, behind the same proxy; the gateway's own port listens on loopback only and stays that way).

```sh
# on the cloud host (Docker with runsc registered)
git clone https://github.com/paoloviviani/Cerea && cd Cerea/kit/sandbox     # or ./get-kit.sh
./configure --cloud-host --cloud-egress-always chat.example.org:443   # the chat's public host:port; add --cloud-egress-allow starter if you want npm, PyPI, GitHub
./configure --check
docker compose up -d

# on the chat host: the command ./configure printed (the token is shown once)
CLOUD_MANAGER_TOKEN=... ./configure --cloud-environments remote --cloud-url https://cloud.example.org --cloud-token-env CLOUD_MANAGER_TOKEN
docker compose up -d
./configure --check
```

`--cloud-host` is `--sandbox-host` with code execution off and cloud environments on. It asks for
`--cloud-egress-always` on a terminal and refuses without it otherwise, and it requires `runsc` (cloud environments
never run without it, so a host without it gets an error and no `.env`). `./configure --check` there also checks that
`SANDBOX_EGRESS_ALWAYS` is a public `host:port` rather than a compose-internal name, that `SANDBOX_EGRESS_IP` lies
inside `SANDBOX_MACHINES_SUBNET` and that subnet clashes with no Docker network, and warns when
`SANDBOX_MACHINES_MAX` x `SANDBOX_MACHINE_MEMORY_MB` is more than the host's memory.

TLS and the token work as for [a separate sandbox host](#a-separate-sandbox-host): the manager listens on
`SANDBOX_BIND:SANDBOX_PORT`, has no TLS of its own, and every call but `GET /v1/health` needs the token.
`./configure --check` on the chat host refuses `remote` while `CLOUD_ENV_CEREA_URL` or `CLOUD_ENV_GATEWAY_URL`
is a name only the compose network resolves (`chat`, `gateway`, `localhost`). `SANDBOX_EGRESS_ALWAYS` on the cloud
host is `host:port` of the chat's public address (443 behind TLS); a private address is allowed there (the
deployment is often on the same network), unlike the registries you list in `SANDBOX_EGRESS_ALLOW`.
The pairing of an environment with Cerea, the gateway access and Delete (which removes the container and the volume
**on the cloud host**) work the same as on the chat host.

What you decide, and what is fixed:

- **gVisor is not optional.** A cloud environment always runs under `runsc`. There is no setting, test or
  debug flag for another runtime and no fallback to `runc`; `SANDBOX_ALLOW_RUNC` applies to code
  execution only. If the daemon has no `runsc` (on the host that runs them), `./configure` leaves cloud environments off and the manager
  refuses to start one (`runsc_unavailable`).
- **The network is one door.** The container's only network is an internal one with no route out, shared
  with `sandbox-egress`, a deny-by-default proxy (and, [see below](#network-isolation), with nothing of the
  host on it: Docker 28 or newer). It always allows Cerea and the gateway. Everything else is
  what you list in `SANDBOX_EGRESS_ALLOW` (`--cloud-egress-allow`, or `starter` for registry.npmjs.org,
  pypi.org, files.pythonhosted.org, github.com, codeload.github.com and objects.githubusercontent.com): package registries and git hosts. A host
  with no port allows 443 and 80; `*.example.org` allows subdomains; a listed name that resolves to a
  private address is refused. A whole public range is a CIDR entry: `203.0.113.0/25`,
  `203.0.113.0/25:5432`, and for IPv6 `[2001:db8:1::]/48` or `[2001:db8:1::]/48:443` (the same port rule:
  no port is 80 and 443, a port is that port only). A range is matched on the **resolved** address, so
  an IP address and a name that resolves into it both pass. It must be public throughout (a private,
  loopback, link-local, CGNAT, metadata, multicast or documentation block is refused), no wider than
  /16 (IPv4) or /32 (IPv6), and written as its network address (`203.0.113.5/25` is an error that shows
  the right one). `./configure` and `--check` refuse a bad range, and so does the proxy at start. With a
  range listed the proxy resolves any name a machine asks for on that port (and no more than that), so
  a name can reach your DNS resolver even when the proxy then refuses it. Empty by default: the environment cannot install packages or clone until you
  list the hosts. Each decision is logged (the destination, never a path). Anything you allow is a place the
  agent can send data to: keep the list short.
- **Limits, per environment, yours.** `SANDBOX_MACHINE_MEMORY_MB` (4096), `_CPUS` (2), `_PIDS` (1024),
  `_SHM_MB` (512, for the browser), `_DISK_MB` (10240), `SANDBOX_MACHINES_PER_USER` (3: how many one user
  may have, `./configure --cloud-per-user N`) and `SANDBOX_MACHINES_MAX` (20, the whole deployment). The disk is a soft
  cap: the volume is a local Docker volume with no hard size, so usage is reported and a start is refused
  above the limit. Budget about the memory limit times the number of environments that run at once.
- **Idle stop.** An environment with no galopin activity (a prompt, a command, a terminal, a running turn)
  for `SANDBOX_MACHINE_IDLE_MINUTES` (60) is stopped. Its volume stays, and Start brings it back. A tab
  left open on /code does not count as activity.
- **Delete is final.** It removes the container and the volume, revokes the environment's credential and
  unpairs it, and touches no other environment of that user. Deleting a user's account does the same for all
  of theirs.
- **No user secret enters it.** Cerea hands the container a one-time code (ten minutes, one use) that
  galopin trades for an environment credential. No identity-provider token, password or session cookie is
  ever in the container. The environment reaches the gateway with short-lived tokens Cerea gives it from
  the user's own background sign-in, so a user who has not signed in since the grant expired must sign in
  again first.
- **Switching it off.** The administrator can turn cloud environments off for the deployment
  (`PUT /api/v2/admin/cloud-environments`, `{"enabled": false}`); the operator's switch
  (`CLOUD_ENVIRONMENTS`, with the manager's `SANDBOX_MACHINES_ENABLED`) is the outer one. Who may use coding agents at all (a group) is the
  gateway's `code_agents` capability, which covers cloud environments too.

The images: `galopin-hosted` (published with each release, built on `galopin`) and `cerea-sandbox` (the
manager, the socket proxy and the egress proxy, one image). The audit log (`/var/lib/sandbox/audit.jsonl`,
one JSON line each) records every create, start, stop, delete and idle stop with the owner.

### Network isolation

A cloud environment cannot reach the host it runs on. Docker normally gives the host an address on every
bridge network it creates (the first one of the subnet), so an "internal" network still lets a container
connect to whatever the host listens on for all interfaces (an SSH server, a database). The machines network is
created with Docker's `isolated` gateway mode (`com.docker.network.bridge.gateway_mode_ipv4`), which gives the
bridge no IPv4 address of its own: a machine has no route to the host, and the egress proxy, which has a fixed
address (`SANDBOX_EGRESS_IP`) on the same network, is the one thing it can reach.

- **Docker 28.0 or newer is required** for cloud environments. `./configure` leaves them off, and
  `./configure --check` reports an error, on an older Docker (an older daemon would ignore the option and leave
  the host reachable). Code execution is not affected: its sandboxes have no network at all.
- **`./configure --check` looks at the live network:** it must be internal, carry the option, and its bridge
  must have no IPv4 address on the host.
- **Upgrading an install that already has cloud environments.** Docker cannot change the options of a network
  that exists, so the network has to be recreated once, and Docker refuses to remove a network while a
  container is on it. Stop the running cloud environments (their volumes and files are kept; a user's **Start**
  brings one back on the new network), remove the egress proxy's container (compose recreates it), and bring the
  stack up:

  ```sh
  ./configure --check     # says whether the network needs this, and prints the commands with your network's name
  docker rm -f $(docker ps -q --filter network=cerea_sandbox-machines --filter label=cerea.sandbox.kind=machine)
  docker compose rm -sf sandbox-egress
  docker compose up -d    # creates the network again, isolated, and starts the proxy on it
  ./configure --check     # the network is isolated and its bridge has no address
  ```

  `./configure --recreate-machines-network` (in `kit/sandbox` on a standalone host) does the two removals
  for you and nothing else: it removes the cloud environments' containers on the network and the egress proxy,
  refuses if anything else is on it, says what it removed, and is safe to repeat. `sh get-kit.sh --upgrade`
  prints it before `docker compose up -d` when you upgrade across 0.72.0, and prints the sandbox host's own
  steps (not the chat's) on a host that has `kit/sandbox/.env`.

  Do not run `docker compose up -d` first while a machine is still on the old network: compose stops the proxy,
  fails to remove the network, and leaves the proxy in a state that needs the `rm -sf` above to recover. With no
  cloud environment running the first command is not needed. The steps are safe to repeat.

  (`cerea_sandbox-machines` is `COMPOSE_PROJECT_NAME` and `_sandbox-machines`; on a standalone host it is
  `cerea-sandbox_sandbox-machines`, and the commands run in `kit/sandbox`.) Nothing relies on the gateway
  address: the subnet's first address may now be given to a machine like any other.

- An integration test (`sandbox/test/network.integration.test.ts`, in CI) brings the network up from the kit's
  compose file and checks that a machine cannot connect to the host, on the old gateway address or on `docker0`,
  while the proxy still tunnels an allowed host and refuses another.

### Reaching services from a cloud environment

A cloud environment has no route out except the egress proxy, so a service it needs has to be on the allow-list
(`--cloud-egress-allow`, see above) **with its port** when that is not 443 or 80: `github.com:22` for git over
SSH, `db.example.org:5432` for a database, or a whole range (`203.0.113.0/25:5432`). What works out of the box:

- **HTTP and HTTPS tools** (curl, git over https, npm, pip, uv, gh, Node 24 with `NODE_USE_ENV_PROXY`) follow
  `HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY` (and the lowercase names), which every process of the environment
  has: the agent's tools and commands, a terminal, a login shell. `NO_PROXY` is empty: everything goes through the
  proxy.
- **ssh, and git over ssh,** go through the proxy by themselves (`/etc/ssh/ssh_config.d/cerea-egress.conf`, a
  `CONNECT` tunnel). A host that is not on the allow-list, or a port that is not, is refused and ssh says so:
  `the egress proxy refused host:22: HTTP/1.1 403 Forbidden (egress proxy: not on the allow-list)`. A user's own
  `~/.ssh/config` is read first, so `Host x` with `ProxyCommand none` bypasses it.
- **Other TCP tools** (a database client, a dynamic binary you built) can run under **proxychains**:
  `proxychains4 psql -h db.example.org ...`. Its configuration, `~/.proxychains/proxychains.conf`, is written
  at every start for the environment's proxy (a file you wrote without the header it starts with is left
  alone). Static binaries (Go programs, for example) ignore it: give those the proxy variables, or tunnel them
  with `nc -X connect -x PROXY:PORT` as ssh does.
- **No UDP and no ICMP:** `ping`, DNS lookups of arbitrary names and QUIC do not work. Names are resolved by the
  proxy, not inside the environment.

### Keeping the image current (the operator's job)

A user's environment runs the `galopin-hosted` image the sandbox manager is set to
(`SANDBOX_MACHINE_IMAGE`, default `galopin-hosted:<the kit's Cerea version>` of the host that runs the
manager). A user cannot change it: Stop then Start makes the container from the manager's current image, on
the same files. So keeping it at the chat's version means upgrading the sandbox host
(`sh get-kit.sh --upgrade` in its checkout, then `docker compose pull && docker compose up -d` in
`kit/sandbox`; on the all-in-one kit, the usual upgrade). A chat host and a sandbox host are upgraded
separately, and the sandbox host may be behind.

What each side sees:

- **Users** see "A newer environment image is available, Restart to update" on a running environment only
  when a restart would help: the manager reports that the image it would start from carries a galopin
  new enough for this Cerea. If the host's image is itself older, or the manager is from before this change and does
  not report its image, users see nothing: a button that cannot work is not shown, and the cause is the
  operator's, not theirs.
- **Administrators** see it on the **Services** page: the sandbox row turns amber with "Cloud environments
  run galopin X; this Cerea expects Y or later: upgrade the sandbox host (kit/sandbox) to Cerea Y".
- **On the sandbox host**, `./configure --check` prints the image cloud environments start from and its
  galopin version, to compare with the chat's Cerea (the host does not know the chat's version).

The galopin version is read from the image's `galopin.version` label (set by the release build), else from
a version tag; an image pinned by digest or a moving tag such as `edge` has neither, so the manager reports
it as unknown and nothing is flagged. The manager reads it with an image inspect (the Docker socket proxy
already allows that for the configured image, and for no other); it never pulls from this.

### Using them: the Agents panel

Where a user pairs a computer there is a second button, **Create cloud environment**. It shows only when
cloud environments are on for that user (the operator's switch, the administrator's, and the gateway's
`code_agents` capability), and at the limit it is disabled and says "You have 3 of 3 cloud environments".
A new environment shows its progress (creating, starting, pairing, ready) and then appears as a computer.
While it is being made, **Stop** and **Delete** are greyed out ("Available once it is ready"); the server
refuses them too (409 `environment_busy`, from the chat and from the manager), so a second tab or an old page
cannot interrupt the creation. If it never comes up, they work again after ten minutes (the life of the
one-time code), and a failed environment can always be deleted. Once ready, a user can **Stop**, **Start**,
**Rename** and **Delete** it from its row's menu (Delete asks first:
"Delete this cloud environment and everything in it? Its files cannot be recovered."). A new environment comes with one workspace, **workspace**
(`/home/galopin/workspace`, on the environment's volume), made once when galopin enrols; if a user deletes it,
it is not made again. Terminals in the environment open **bash** (`SHELL=/bin/bash` in the image), not plain
`sh`. Both apply to environments created after the update; an existing one gets bash after its container is
recreated (Stop, then Start) and keeps having no default workspace. The row says whether it
is running, stopped (by the user or after the idle time), starting, or failed with the reason, and how much of
its disk it uses. A user whose background sign-in has run out is asked to sign in to Cerea again before
creating one. When you switch cloud environments off, existing ones show as stopped, with a note; their
owners can still delete them.

### Server API

Every call is keyed by the signed-in user, and every per-environment call also names the environment's id:
an id that is another user's is a 404, the same as an unknown one.

| Call                                            | Does                                                                              |
| ----------------------------------------------- | --------------------------------------------------------------------------------- |
| `GET /api/v2/code/cloud/availability`           | enabled or why not, manager and `runsc` health, gateway access, limit and used    |
| `GET /api/v2/code/cloud`                        | the user's environments: `starting`, `ready`, `stopped`, `failed`, disk, limits   |
| `POST /api/v2/code/cloud`                       | create (optional `name`): mint the code, start; 409 `limit` past the user's limit |
| `GET`, `PATCH`, `DELETE /api/v2/code/cloud/:id` | status; rename; stop, delete the volume, unpair                                   |
| `POST /api/v2/code/cloud/:id/stop`, `…/start`   | stop (volume kept), start                                                         |

Stop and delete answer 409 `environment_busy` while the environment is being created (`creating: true` in its
view). The manager refuses them the same way, and its machine view carries `creating`.
