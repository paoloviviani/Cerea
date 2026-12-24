# Server sandboxes

!!! info "For administrators who want model-written code to run on the server"

    Server sandboxes run code in isolated containers on a host you control, instead of in the user's
    browser. They are **off by default**. Hosted agent computers, built on the same manager, are on
    [Cloud environments](cloud-environments.md).

With the sandbox on, the assistant's `execute_code` runs there. Python blocks in an answer are then
only shown, not run; they run in the browser ([Pyodide](pyodide.md)) only where `execute_code` is off.

## Turn it on

You need gVisor on the host that runs the sandboxes (see [Install gVisor](#install-gvisor)). Then:

```sh
./configure --sandbox local --code-execution server
docker compose up -d
./configure --check
```

Two settings are involved, both off by default: the sandboxes (`SANDBOX`) and where the model's code
runs (`CHAT_CODE_EXECUTION`, set by `--code-execution browser|server|off`).

### The switch

`SANDBOX` in `.env`; `./configure` writes the rest.

| `SANDBOX`       | What runs                          | You give                                |
| --------------- | ---------------------------------- | --------------------------------------- |
| `off` (default) | nothing                            | nothing                                 |
| `local`         | the manager and socket proxy, here | nothing: the token and address are made |
| `remote`        | the manager on another host        | its URL and token                       |

```sh
./configure --sandbox local
./configure --sandbox remote --sandbox-url https://sandbox.example.org --sandbox-token-env SANDBOX_MANAGER_TOKEN
./configure --sandbox off
docker compose up -d
```

- `local` adds the `sandbox` profile and mints `SANDBOX_MANAGER_TOKEN`.
- `remote` takes the token from an environment variable, never the command line (other users of the
  host can read that).
- `local` needs gVisor. If Docker has no `runsc` runtime, `./configure` leaves `SANDBOX=off` and says
  so. It never changes the Docker daemon's configuration.
- A half setting (`local` without a token, `off` with a URL) is reported by `./configure --check` and
  in the chat's log, and treated as off.

The chat reads the `SANDBOX*` settings from its environment only, so a setting saved in the
administration pages cannot point it at another manager.

If `SANDBOX` is off or the manager does not answer, `execute_code` **runs in the browser instead**,
automatically, and the chat logs it. The chat keeps asking the manager and switches back when it
answers. Once code has started in a sandbox there is no fallback: a failure is the run's error.

## Install gVisor

On the host that will run the sandboxes (the chat host for `local`, the sandbox host for `remote`).
It restarts Docker, so plan it.

```sh
# Install runsc from https://gvisor.dev/docs/user_guide/install/, then:
sudo runsc install        # registers the runtime in /etc/docker/daemon.json
sudo systemctl restart docker
docker info --format '{{json .Runtimes}}'    # must list runsc
docker run --rm --runtime=runsc hello-world
```

Rootless Docker, Docker Desktop and some hosted container platforms do not support custom runtimes:
use a Linux host with the standard Docker Engine.

!!! warning "Never use `runc` for real users"

    `SANDBOX_RUNTIME=runc` with `SANDBOX_ALLOW_RUNC=true` runs sandboxes on the host's own kernel,
    with no gVisor in between. It is for development and tests only, and the manager warns at every
    start.

## What users get

- **A preinstalled stack, no network.** Python 3.13 with numpy, pandas, scipy, scikit-learn,
  matplotlib, seaborn, sympy, Pillow, lxml, python-docx, openpyxl, XlsxWriter, python-pptx, pypdf
  and reportlab. Nothing can be installed or downloaded.
- **State lasts.** One sandbox per chat: variables and files stay between calls. It is released after
  about 20 idle minutes; the next call gets a new one and the model is told.
- **Files in.** Attachments are at `/mnt/data/<name>`, with extracted text beside them. A file a
  privacy rule withheld is never copied. Files made by the document tools are not copied.
- **Files out.** Files under `/mnt/output/` become download cards: at most 20 files of 8 MiB a run.
- **Output** is text, cut at 8,000 characters.
- A run is stopped after `CHAT_CODE_RUN_TIMEOUT_SECONDS` (60 s by default) and the interpreter
  restarts.
- When the limits below are reached, or the manager is down, a call **runs in the browser** and the
  model is told. A scheduled run has no browser and fails instead.
- The page does not need to stay open.

With several chat replicas, a chat's next call may lease a second sandbox (released when idle). Run one
replica, or accept that.

### Code mode: calling the chat's tools from code

With **Code mode** on (Administration → Assistant → Code mode, on by default) sandboxed code can call
the chat's tools:

```python
rows = tools.call("search_issues", query="label:bug")
```

Each call passes the same checks as one the assistant makes: the tools enabled for the chat, approval
cards, the blocker and the audit. A tool set to ask shows its card and the run waits, up to about three
minutes. The sandbox still has no network and no credentials. Limits: 100 calls a run, 4 MiB a result,
16 MiB a run. `execute_code`, `agent_start`, `agent_send`, `agent_stop`, `agent_delete`, `helpers` and tools that wait on a question
cannot be called. Output of a run that used tools is treated as untrusted. A background thread left by an earlier
run in the same sandbox can still make calls during a later one, which are attributed to the later run.

## A separate sandbox host

Run sandboxes on their own machine when they should not share a host with the chat (more CPU, a
different trust zone). `kit/sandbox/` has its own compose file and `.env`.

```sh
# on the sandbox host (runsc installed)
git clone https://github.com/paoloviviani/Cerea && cd Cerea/kit/sandbox     # or ./get-kit.sh
./configure                  # writes .env, mints the token, prints the command for the chat host
./configure --check
docker compose up -d

# on the chat host: the command ./configure printed (the token is shown once)
SANDBOX_MANAGER_TOKEN=... ./configure --sandbox remote --sandbox-url https://sandbox.example.org --sandbox-token-env SANDBOX_MANAGER_TOKEN
docker compose up -d
```

`kit/sandbox/configure` works only on `kit/sandbox/.env`, never on the full stack's files or Docker's
settings, and keeps your values and the token on a re-run.

| Option                                | Sets                                                        |
| ------------------------------------- | ----------------------------------------------------------- |
| `--exec on\|off`                      | code execution (on unless `off`)                            |
| `--cloud-environments on\|off`        | [cloud environments](cloud-environments.md)                 |
| `--cloud-host`                        | cloud environments only, code execution off                 |
| `--bind ADDR`, `--port N`             | where the manager listens (default `127.0.0.1:8080`)        |
| `--docker-gid N`                      | the Docker socket's group (read from the socket by default) |
| `--cloud-egress-always HOST:PORT,...` | the chat and gateway as this host reaches them              |
| `--cloud-egress-allow HOSTS\|starter` | other hosts cloud environments may reach                    |
| `--cloud-per-user N`                  | cloud environments per user                                 |
| `--rotate-token`                      | a new token (tell every chat host)                          |
| `--check`                             | everything that is wrong, at once                           |

!!! warning "Protect the token"

    The manager has **no TLS of its own** and the token is a bearer secret. Either put a TLS reverse
    proxy in front of it on the same host, or bind it to a private address (VPN or LAN) and use
    `http://` there. Never expose it on an untrusted network without TLS. Every call but
    `GET /v1/health` needs the token.

```
sandbox.example.org {
    reverse_proxy 127.0.0.1:8080
}
```

The socket proxy never publishes a port.

**A self-signed certificate.** `./configure --sandbox-tls-insecure on` (and `--cloud-tls-insecure on` for
the cloud environments manager) makes the chat accept it, for that one connection to a `remote`
`https://` manager. **It does not protect the token** from anyone who can intercept that network: they
can read and replay it. The chat and `./configure --check` warn while it is on. Prefer a certificate the
chat can verify, or plain `http://` on a trusted private network.

## How the host is protected

- **Only the socket proxy has the Docker socket.** It allows just the manager's calls, only on
  containers carrying this deployment's labels, and checks each create request, so even a compromised
  manager cannot ask for a privileged container, host mount, network, capability, root user, another
  image or another runtime.
- **Each sandbox is its own container:** `runsc`, non-root, read-only root, a small RAM-backed
  workspace, no host mounts, all capabilities dropped, `no-new-privileges`, no swap, memory, CPU and
  process limits, and **no network at all**.
- One sandbox cannot see another's files, and a sandbox answers only to the user it was made for.
- The manager and socket proxy have read-only roots, no capabilities, limits and internal networks.
- **No secret is ever put inside a sandbox.**

### The audit log grows

Every lease, command, file transfer, release and denial is one JSON line in
`/var/lib/sandbox/audit.jsonl` (the `sandbox-audit` volume), and on the manager's output prefixed
`audit `. It holds sizes, counts and a short hash of a command, never the command, a file name or
content. **It is never rotated or trimmed.** Rotate it with `logrotate` on the volume's path
(`docker volume inspect <project>_sandbox-audit`) using `copytruncate`, or ship the output to your log
system. Keep what your policy requires before deleting.

## Sizing

Variables in `.env`; empty means the default. A request above a maximum is refused, never reduced. Most
maximums have a `SANDBOX_EXEC_MAX_*` variable; the output maximum is
`SANDBOX_EXEC_MAX_OUTPUT_BYTES_CAP` and the idle one `SANDBOX_MAX_IDLE_SECONDS`.

| Per sandbox         | Variable                        | Default | Maximum |
| ------------------- | ------------------------------- | ------- | ------- |
| Memory              | `SANDBOX_EXEC_MEMORY_MB`        | 1024 MB | 2048 MB |
| CPUs                | `SANDBOX_EXEC_CPUS`             | 1       | 2       |
| Processes           | `SANDBOX_EXEC_PIDS`             | 256     | 1024    |
| Workspace (in RAM)  | `SANDBOX_EXEC_WORKSPACE_MB`     | 256 MB  | 1024 MB |
| Time of one call    | `SANDBOX_EXEC_TIMEOUT_SECONDS`  | 30 s    | 300 s   |
| Output of one call  | `SANDBOX_EXEC_MAX_OUTPUT_BYTES` | 256 KiB | 1 MiB   |
| A file put or got   | `SANDBOX_MAX_FILE_BYTES`        | 8 MiB   |         |
| Idle before release | `SANDBOX_IDLE_SECONDS`          | 20 min  | 60 min  |
| Lifetime            | `SANDBOX_MAX_LIFETIME_SECONDS`  | 4 h     |         |

| Total                    | Variable                       | Default |
| ------------------------ | ------------------------------ | ------- |
| Sandboxes at once        | `SANDBOX_MAX_LEASES`           | 8       |
| Sandboxes per user       | `SANDBOX_MAX_LEASES_PER_OWNER` | 3       |
| Requests handled at once | `SANDBOX_MAX_INFLIGHT`         | 16      |
| File transfers at once   | `SANDBOX_MAX_FILE_TRANSFERS`   | 4       |

A request over a total gets `429 quota_exceeded`; over the request limit, `503 busy`. There is no warm
pool yet (`SANDBOX_WARM_POOL_SIZE` is ignored).

**Services:** the manager is capped at 512 MB, 0.5 CPU, 128 processes (`SANDBOX_MANAGER_MEM_LIMIT`,
`_CPUS`, `_PIDS`) and the socket proxy at 128 MB, 0.25 CPU, 64 (`SANDBOX_PROXY_*`). The manager buffers
call output and file transfers, so if you raise `SANDBOX_MAX_INFLIGHT`, `SANDBOX_MAX_FILE_TRANSFERS`,
`SANDBOX_MAX_FILE_BYTES` or `SANDBOX_EXEC_MAX_OUTPUT_BYTES_CAP`, raise `SANDBOX_MANAGER_MEM_LIMIT` too. Its worst case is about
`64 MB + (INFLIGHT - FILE_TRANSFERS) x 15 x max output + FILE_TRANSFERS x 4 x max file`: about 370 MB
with the defaults.

**Capacity.** Limits are caps, not reservations, but plan for the worst case: with the defaults, N
sandboxes can use N GB and N CPUs, plus about 0.65 GB for the services. Eight at once want a host with
8 to 16 GB to spare. On a 4 to 8 GB host shared with the stack, set `SANDBOX_MAX_LEASES` to 3 or 4. Keep
the per-user limit low enough that one user cannot take them all. Lowering `SANDBOX_IDLE_SECONDS` frees
idle sandboxes sooner.

## A shared budget

By default eight sandboxes may each use their limit at once. To let each burst while all together stay
inside a total, set totals, a reservation per sandbox and, for a real ceiling, a systemd slice.

| Setting                              | Meaning                             | Default          |
| ------------------------------------ | ----------------------------------- | ---------------- |
| `SANDBOX_TOTAL_MEMORY_MB`            | Memory all sandboxes may reserve    | no limit         |
| `SANDBOX_TOTAL_CPUS`                 | CPUs they may reserve (`1.5` works) | no limit         |
| `SANDBOX_EXEC_MEMORY_RESERVATION_MB` | One sandbox's reservation           | its memory limit |
| `SANDBOX_EXEC_CPU_RESERVATION`       | One sandbox's CPU reservation       | its CPU limit    |
| `SANDBOX_CGROUP_PARENT`              | A slice capping all sandboxes       | no slice         |

- **Admission counts reservations.** A new sandbox that would pass a total is refused and the call runs
  in the browser.
- A limit above the reservation is a burst: under pressure sandboxes are pushed back towards their
  reservation.
- **Reservations alone do not cap the sum.** Only the slice does.
- The manager refuses to start if a reservation exceeds its limit, or one sandbox's limit or maximum
  exceeds the total.
- A sandbox that passes its memory limit or the slice's is killed. The chat says it ran out of memory,
  and the next call gets a fresh sandbox.
- After a restart, the manager removes its old sandboxes before leasing again. If it cannot,
  `/v1/health` says `"sweep": "blocked"` and the log says why.

**Create the slice** once, on the Docker host (Cerea never creates it):

```bash
sudo tee /etc/systemd/system/cerea-sandbox.slice >/dev/null <<'EOF2'
[Slice]
CPUQuota=150%
MemoryMax=1536M
EOF2
sudo systemctl daemon-reload
systemctl show -p MemoryMax,CPUQuotaPerSecUSec cerea-sandbox.slice   # check
```

Then set `SANDBOX_CGROUP_PARENT=cerea-sandbox.slice` in `.env` and run `docker compose up -d`.

- It needs **cgroup v2** (`docker info --format '{{.CgroupVersion}}'` says `2`) and Docker's **systemd
  cgroup driver** (`{{.CgroupDriver}}` says `systemd`). With `cgroupfs`, create the cgroup by hand or
  switch drivers.
- A `-` in a slice name means nesting (`cerea-sandbox.slice` sits in `cerea.slice`), so put the cap on
  `cerea-sandbox.slice` itself. systemd's own slices and the root are refused.
- **A slice that does not exist is created empty and caps nothing.** `./configure --check` only warns
  about that, about no caps, or about cgroup v1. The standalone sandbox host has no such check for this:
  run `systemctl show` there yourself.

**A small-box preset** (1.5 CPU and 1.5 GB for all sandboxes):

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

Three sandboxes reserve 1.5 CPU and 1536 MB, so a fourth is refused; one alone may use 1 CPU and 1 GB.
Leave about 0.65 GB of host memory for the manager and proxy. On a VM that only runs the sandbox host,
the VM is already the outer wall: set totals a little under it (leave about 1 GB for the system) and no
slice.

## Troubleshooting

- **"runsc is not registered".** Install it as above, or use `--sandbox remote`.
- **The chat logs "the manager is configured but not reachable".** Check
  `docker compose ps sandbox-manager sandbox-socket-proxy` and their logs; for `remote`, the URL, TLS and
  token.
- **The manager logs `orphan sweep failed`.** The socket proxy was not ready or cannot read the Docker
  socket: compare `SANDBOX_DOCKER_GID` with `stat -c %g /var/run/docker.sock`.
- **`503 sandbox_start_failed`.** Usually the runtime is not registered or the image cannot be pulled.
  The audit log has Docker's error.
