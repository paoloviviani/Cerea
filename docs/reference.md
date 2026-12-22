# Reference

!!! info "For everyone"

    Links to the specifications and other documents this site does not repeat.

## In this repository

- [`agent/PROTOCOL.md`](https://github.com/paoloviviani/Cerea/blob/main/agent/PROTOCOL.md):
  the protocol between the chat and galopin. Binding for both ends.
- [`agent/README.md`](https://github.com/paoloviviani/Cerea/blob/main/agent/README.md):
  building and testing galopin.
- [`CONTRIBUTING.md`](https://github.com/paoloviviani/Cerea/blob/main/CONTRIBUTING.md),
  [`SECURITY.md`](https://github.com/paoloviviani/Cerea/blob/main/SECURITY.md),
  [`PRIVACY.md`](https://github.com/paoloviviani/Cerea/blob/main/PRIVACY.md),
  [`LICENSE`](https://github.com/paoloviviani/Cerea/blob/main/LICENSE) (Apache-2.0)
  and [`NOTICE`](https://github.com/paoloviviani/Cerea/blob/main/NOTICE).

## Upstream chat-ui

Cerea is a hard fork of [huggingface/chat-ui](https://github.com/huggingface/chat-ui) (Apache-2.0)
and no longer follows it. Upstream's documentation is still in this repository, unmaintained: much of
it does not apply to Cerea, and where it disagrees with this site, this site is right.

- [Configuration overview](https://github.com/paoloviviani/Cerea/blob/main/docs/source/configuration/overview.md)
- [OpenID](https://github.com/paoloviviani/Cerea/blob/main/docs/source/configuration/open-id.md),
  [MCP tools](https://github.com/paoloviviani/Cerea/blob/main/docs/source/configuration/mcp-tools.md),
  [metrics](https://github.com/paoloviviani/Cerea/blob/main/docs/source/configuration/metrics.md)
  and [theming](https://github.com/paoloviviani/Cerea/blob/main/docs/source/configuration/theming.md)
- [Architecture](https://github.com/paoloviviani/Cerea/blob/main/docs/source/developing/architecture.md)

## The rest of the stack

- **Pystino**, the gateway and console, has its own
  [documentation site](https://paoloviviani.github.io/Pystino/): identity and administrators,
  accounting and quotas, redaction, the console, and what it provides to coding agents.
- **The deploy kit** (`kit/` in this repository): [install and upgrade runbook](deploy-kit.md). See
  also [Deploying](deploy.md).
