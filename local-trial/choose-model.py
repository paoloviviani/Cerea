"""Ask which model the trial should use, and keep the answer in a file only you can read.

The key is typed here, never on a command line, and is not shown.
"""

import asyncio
import getpass
import json
import os
import signal
import sys
from pathlib import Path

import httpx
from gateway.models import ModelKind
from gateway.pricing import kinds_by_id, limits_by_id
from gateway.server_probe import flavour_from_models, identify


def ask(question: str, default: str = "") -> str:
    try:
        return input(f"{question} [{default}]: " if default else f"{question}: ").strip() or default
    except EOFError:
        sys.exit("\nNothing was changed.")


def ask_key() -> str:
    question = "Key (leave empty if it needs none; it is not shown): "
    try:
        return (getpass.getpass(question) if sys.stdin.isatty() else input(question)).strip()
    except EOFError:
        sys.exit("\nNothing was changed.")


async def listing(http: httpx.AsyncClient, address: str, key: str) -> tuple[str, dict]:
    """The address that answered, and what it lists. /v1 is added where it was left out."""
    headers = {"authorization": f"Bearer {key}"} if key else {}
    refused, problem = "", ""
    for base in [address] if address.endswith("/v1") else [f"{address}/v1", address]:
        try:
            answer = await http.get(f"{base}/models", headers=headers)
            if answer.status_code in (401, 403):
                refused = refused or f"{base} refused the key ({answer.status_code})."
            elif answer.is_success and isinstance(answer.json().get("data"), list):
                return base, answer.json()
            else:
                problem = problem or f"it answered {answer.status_code}, not a list of models"
        except (httpx.HTTPError, httpx.InvalidURL, ValueError, AttributeError) as error:
            problem = problem or str(error) or type(error).__name__
    sys.exit(f"{refused or f'No models found at {address}: {problem}.'} Nothing was changed.")


async def try_it(http: httpx.AsyncClient, address: str, key: str, name: str) -> None:
    """One short answer: some addresses list their models whatever the key."""
    print("Asking it for one short answer...")
    try:
        answer = await http.post(
            f"{address}/chat/completions",
            headers={"authorization": f"Bearer {key}"} if key else {},
            json={"model": name, "messages": [{"role": "user", "content": "Say hello."}]},
            timeout=httpx.Timeout(300, connect=20),
        )
    except httpx.HTTPError as error:
        sys.exit(f"No answer from {name}: {error or type(error).__name__}. Nothing was changed.")
    if not answer.is_success:
        sys.exit(f"{name} answered with an error ({answer.status_code}): {answer.text[:300]}\nNothing was changed.")


async def main() -> None:
    target = Path(sys.argv[1])
    print("Which model should Cerea use? Any OpenAI-compatible address works, on this Mac or elsewhere.")
    address = ask("Address", "http://127.0.0.1:1234/v1").rstrip("/")
    if not address.startswith(("http://", "https://")):
        address = f"http://{address}"
    key = ask_key()
    async with httpx.AsyncClient(timeout=20) as http:
        address, payload = await listing(http, address, key)
        names = [name for name, kind in kinds_by_id(payload).items() if kind is ModelKind.CHAT]
        if not names:
            sys.exit(f"{address} lists no chat models. Nothing was changed.")
        for number, name in enumerate(names, 1):
            print(f"  {number}. {name}")
        choice = ask("Model, by number or name", "1")
        name = names[int(choice) - 1] if choice.isdigit() and 0 < int(choice) <= len(names) else choice
        if name not in names:
            sys.exit(f"{name} is not in the list. Nothing was changed.")
        await try_it(http, address, key, name)
        flavour = flavour_from_models(payload)
        context = limits_by_id(payload).get(name, (None, None))[0]
        if context is None and flavour:
            context = (await identify(http, address, key or None, flavour))[0].context_window
    if context is None:
        print("The address does not say how long a chat the model can hold.")
        answer = ask("Context length set in your model server, in tokens", "32768")
        if not answer.isdigit() or int(answer) < 1:
            sys.exit("That is not a number of tokens. Nothing was changed.")
        context = int(answer)
    if context < 16384:
        print(f"Note: {context} tokens is short. Cerea's own instructions take about 7,500 of them.")
    part = target.with_suffix(".part")
    part.unlink(missing_ok=True)
    with os.fdopen(os.open(part, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as out:
        json.dump({"address": address, "key": key, "model": name, "context": context,
                   "plugin": flavour or "generic"}, out)
    part.replace(target)
    print(f"Cerea will use {name}, {context} tokens of context.")


# Without this, asyncio keeps Ctrl-C to itself while a question waits.
signal.signal(signal.SIGINT, lambda *_: sys.exit("\nNothing was changed."))
asyncio.run(main())
