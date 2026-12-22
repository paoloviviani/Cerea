# Pystino's `deploy/` before ADR 0162

`compose.yaml` and `.env.example` here are Pystino's hand-written deployment files
at Pystino `origin/main` `82e129af`, kept as the baseline `test_gen_pystino_deploy.py`
compares the generated gateway-only compose against, difference by difference.
They are test data: nothing reads them at deploy time, and they are not updated
when Pystino moves to generated files.
