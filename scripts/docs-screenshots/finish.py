"""Turn the PNGs the Playwright run wrote ($SHOTS_OUT) into the WebP files under docs/assets.

    uv run --with pillow python scripts/docs-screenshots/finish.py [SHOTS_OUT]

Each file is at most 1600 px wide, WebP, and small. The two home images also get a framed
(browser window) version.
"""

import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parents[2]
ASSETS = ROOT / "docs" / "assets"
SHOTS = ASSETS / "screenshots"
OUT = Path(sys.argv[1] if len(sys.argv) > 1 else "/var/tmp/shots-tmp/out")

# png (in OUT) -> webp (under docs/assets)
PLAIN = {
    "cerea-chat-light": "cerea-chat-light.webp",
    "cerea-chat-dark": "cerea-chat-dark.webp",
    "chat-new-chat": "screenshots/chat-new-chat.webp",
    "chat-web-search": "screenshots/chat-web-search.webp",
    "chat-artifact-table": "screenshots/chat-artifact-table.webp",
    "chat-share-dialog": "screenshots/chat-share-dialog.webp",
    "schedules": "screenshots/schedules.webp",
    "agents-pair-dialog": "screenshots/agents-pair-dialog.webp",
    "agents-phone": "screenshots/agents-phone.webp",
    "agents-session-waiting": "screenshots/agents-session-waiting.webp",
    "agents-session-waiting-dark": "screenshots/agents-session-waiting-dark.webp",
    "agents-workspace-screen": "screenshots/agents-workspace-screen.webp",
    "workspace-agents-connectors": "screenshots/workspace-agents-connectors.webp",
    "workspace-knowledge": "screenshots/workspace-knowledge.webp",
    "chat-approval-card": "screenshots/chat-approval-card.webp",
    "agents-auto-reviewer": "screenshots/agents-auto-reviewer.webp",
    "settings-usage": "screenshots/settings-usage.webp",
    "settings-appearance": "screenshots/settings-appearance.webp",
    "user-menu-quota": "screenshots/user-menu-quota.webp",
    "project-settings": "screenshots/project-settings.webp",
    "project-advanced": "screenshots/project-advanced.webp",
    "pdf-edit": "screenshots/pdf-edit.webp",
    "helper-transcript": "screenshots/helper-transcript.webp",
    "browser-extension-setup": "screenshots/browser-extension-setup.webp",
    "browser-extension-panel": "screenshots/browser-extension-panel.webp",
    "browser-approval": "screenshots/browser-approval.webp",
    "connectors-browser": "screenshots/connectors-browser.webp",
    "agent-shown-file": "screenshots/agent-shown-file.webp",
    # office.spec.ts: documents, decks, tables and the Office editor (docs and the landing page)
    "office-document-light": "screenshots/office-document-light.webp",
    "office-document-dark": "screenshots/office-document-dark.webp",
    "office-document-slash": "screenshots/office-document-slash.webp",
    "office-document-export": "screenshots/office-document-export.webp",
    "office-document-turns": "screenshots/office-document-turns.webp",
    "office-document-phone-light": "screenshots/office-document-phone-light.webp",
    "office-document-phone-dark": "screenshots/office-document-phone-dark.webp",
    "office-deck-light": "screenshots/office-deck-light.webp",
    "office-deck-dark": "screenshots/office-deck-dark.webp",
    "office-table": "screenshots/office-table.webp",
    "office-editor-light": "screenshots/office-editor-light.webp",
    "office-editor-dark": "screenshots/office-editor-dark.webp",
    "office-editor-phone": "screenshots/office-editor-phone.webp",
}


def save(image: Image.Image, target: Path, quality: int = 82) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    if image.width > 1600:
        image = image.resize((1600, round(image.height * 1600 / image.width)), Image.LANCZOS)
    image.save(target, "WEBP", quality=quality, method=6)
    print(f"{target.relative_to(ROOT)}  {image.width}x{image.height}  {target.stat().st_size // 1024} KB")


def framed(shot: Image.Image, dark: bool) -> Image.Image:
    """The screenshot in a browser window: traffic lights, an address pill, rounded corners, a soft shadow."""
    shot = shot.convert("RGB")
    width = 1516
    height = round(shot.height * width / shot.width)
    shot = shot.resize((width, height), Image.LANCZOS)
    bar = 50
    margin_x, margin_top, margin_bottom = 42, 28, 62
    canvas = Image.new("RGBA", (width + 2 * margin_x, bar + height + margin_top + margin_bottom), (0, 0, 0, 0))
    window = Image.new("RGBA", (width, bar + height), (0, 0, 0, 0))
    chrome = (44, 44, 46) if dark else (238, 238, 240)
    pill = (28, 28, 30) if dark else (255, 255, 255)
    text = (170, 170, 175) if dark else (120, 120, 125)
    draw = ImageDraw.Draw(window)
    draw.rectangle((0, 0, width, bar), fill=chrome)
    for i, colour in enumerate(((255, 95, 87), (254, 188, 46), (40, 200, 64))):
        cx = 24 + i * 22
        draw.ellipse((cx - 7, bar // 2 - 7, cx + 7, bar // 2 + 7), fill=colour)
    draw.rounded_rectangle((width // 2 - 220, 10, width // 2 + 220, bar - 10), radius=15, fill=pill)
    label = "cerea.example.org"
    draw.text((width // 2 - draw.textlength(label) / 2, bar // 2 - 6), label, fill=text)
    window.paste(shot, (0, bar))
    mask = Image.new("L", window.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, window.width - 1, window.height - 1), radius=16, fill=255)
    shadow = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    shadow.paste((0, 0, 0, 90), (margin_x, margin_top + 14), mask)
    shadow = shadow.filter(ImageFilter.GaussianBlur(18))
    canvas.alpha_composite(shadow)
    canvas.paste(window, (margin_x, margin_top), mask)
    return canvas


for name, target in PLAIN.items():
    source = OUT / f"{name}.png"
    if not source.exists():
        print(f"missing {source}", file=sys.stderr)
        continue
    image = Image.open(source).convert("RGB")
    save(image, ASSETS / target)

# The side pane alone (the right half of a 1440-wide window), for the landing page's small figures
for name in ("office-deck", "office-editor"):
    for theme in ("light", "dark"):
        source = OUT / f"{name}-{theme}.png"
        if source.exists():
            shot = Image.open(source).convert("RGB")
            k = shot.width / 1440
            pane = shot.crop((round(700 * k), 0, shot.width, shot.height))
            save(pane, SHOTS / f"{name}-pane-{theme}.webp")

for theme in ("light", "dark"):
    source = OUT / f"cerea-chat-{theme}.png"
    if source.exists():
        save(framed(Image.open(source), theme == "dark"), ASSETS / f"cerea-chat-{theme}-framed.webp", 84)
