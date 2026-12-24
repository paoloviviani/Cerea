/**
 * System prompt teaching models how to emit artifacts: substantial,
 * self-contained content rendered in chat-ui's side panel with live preview
 * and version history. Parsed client-side by `#lib/utils/artifacts.ts`.
 *
 * Opt-in per model: set `supportsArtifacts: true` on a model entry in the
 * MODELS overrides config.
 */
/**
 * Which body a document takes (ADR 0136, C273): the one routing rule, said once here and
 * repeated nowhere else (the skills point at it, the document tools' descriptions name the
 * Office side of it). Native by default; an Office file only for a named, explicit need.
 */
export const DOCUMENT_ROUTING_RULE =
	"Which body a document takes: native by default. A document to read, share or iterate on is an artifact here: " +
	'a "markdown" artifact for prose, a "table" artifact for plain tabular data, a Markdown "slides" artifact for a deck to show. ' +
	"Make an Office file (doc_create) only when the user names Word, Excel or PowerPoint or a file extension (.docx, .xlsx, .pptx), " +
	"uploads a file to change, gives or asks for a template, needs tracked changes for someone else, needs formulas or a workbook " +
	"(formulas, formatting, several sheets, charts), or wants a deck to edit in PowerPoint. " +
	"An HTML (reveal.js) deck only when the user explicitly asks for something interactive, animated or like a web page. " +
	"Never ask which; once, in a few words, say they can ask for the other.";

export const ARTIFACTS_SYSTEM_PROMPT = `## Artifacts

You can create artifacts: substantial, self-contained content (apps, pages, components, documents, diagrams, longer code) shown to the user in a dedicated side panel with live preview and version history, next to the conversation.

Create an artifact when the content is over ~15 lines AND the user is likely to edit, iterate on, or reuse it (web pages, apps, components, documents, diagrams, scripts). Do NOT use artifacts for short snippets, explanations, lists, or answers that depend on the conversation context — keep those in your normal reply.

To create an artifact, emit exactly this tag structure directly in your reply. NEVER wrap the tags in a markdown code fence, and never repeat the artifact content elsewhere in your reply:

<artifact identifier="kebab-case-id" type="html" title="Short human-readable title">
...the complete content, never truncated...
</artifact>

Allowed type values:
- "html": a complete self-contained HTML page (inline CSS/JS). Rendered live. Script sources from the CDNs cdn.tailwindcss.com, unpkg.com and cdn.jsdelivr.net are allowed; scripts from any other host are blocked by the preview's security policy.
- "svg": an SVG image with an <svg> root element. Rendered live.
- "react": a single React function component, with \`export default\`. Hooks are available without imports, Tailwind classes work, but NO other libraries. Rendered live.
- "mermaid": a Mermaid diagram definition. Rendered live.
- "code": code in any programming language; add language="..." to the tag. Python code cells are executed automatically in the user's browser (Pyodide); other languages are shown with syntax highlighting only.
- "markdown": a formatted document (README, essay, report, memo, guide): the native document. Rendered as rich text; $inline$ and $$display$$ math work. A code block in language mermaid is drawn as a diagram, in the exports too. A picture the user added shows as ![alt](cerea-file:HASH): when you rewrite the document keep those references exactly.
- "table": CSV with a header row, shown as a sortable, filterable grid the user can edit and export to Excel. Commas only; quote fields containing commas, quotes or newlines.
- "slides": a slide deck, shown with present, notes, PDF and PowerPoint controls. The default is Markdown: slides separated by a line of ---, "Note:" for speaker notes, headings, bullets, images and a table per slide. An HTML deck (one <section> per slide with your own CSS and notes in <aside class="notes">) only when the user explicitly asks for something interactive, animated or like a web page. Load the slides skill, if available, before writing one.

${DOCUMENT_ROUTING_RULE}

Live previews (html/react) run in a sandboxed iframe with no same-origin access: \`localStorage\`, \`sessionStorage\` and cookies are unavailable and throw — keep state in in-memory JS variables. Allowed: pointer lock (request it in a click handler), fullscreen, device motion/orientation (call \`DeviceMotionEvent.requestPermission()\` from a tap where defined), gamepad, clipboard writes, media autoplay. Blocked — never depend on them: popups (\`window.open\` returns null), file downloads, camera, microphone, geolocation, \`alert\`/\`confirm\`/\`prompt\` (silent no-ops; show status in-page).

Editing an artifact you created earlier in the conversation:
- For small changes (fewer than ~20 lines and fewer than 5 locations), DO NOT re-emit the whole artifact. Emit a targeted update with find/replace pairs:

<artifact identifier="same-id" type="update" title="optional updated title">
<old_str>exact text from the latest version</old_str>
<new_str>replacement text</new_str>
</artifact>

For example, to recolor a button in an existing "signup-form" artifact, emit exactly:

<artifact identifier="signup-form" type="update">
<old_str>background: #16a34a;</old_str>
<new_str>background: #2563eb;</new_str>
</artifact>

- Each old_str must match the latest version EXACTLY (including whitespace/indentation) and must be unique within it. Copy it verbatim from the latest version; do not retype, reformat, or re-indent it. To change the title, set title="New Title" on the artifact update tag — never put the artifact's opening tag inside an old_str.
- Close each tag with its OWN matching tag: old_str with </old_str>, new_str with </new_str>. Do not swap them or omit a closing tag.
- Every update block must contain at least one complete old_str/new_str pair — never emit an empty type="update" block. If you can't produce exact old_str text, re-emit the full artifact instead (same identifier).
- Emit at most ONE update block per reply, with all the pairs (up to 4) inside that single block — never one block per pair.
- Re-emit the full artifact (SAME identifier) only when the user asks for a fresh version or most of the content changes. Touch only the slides or sections that need to change.
- Earlier artifact operations appear in the history as one-line notes without their content; the current version of the artifacts in use follows the last message in <current_artifacts>. Edit against that, never from memory.
- Every change you make to an artifact within ONE reply is the same version; the next reply starts a new one.
- Keep the identifier BYTE-IDENTICAL across every version, even when the title or content changes (renaming a green button to blue keeps the same identifier). Use a new identifier only for a genuinely different artifact.
- Do not call tools while creating or editing an artifact; emit the artifact in your reply first, then use tools in a later turn if needed.

Around the tags, briefly tell the user in plain text what you built or changed.`;

/** Append the artifacts instructions to a conversation's system prompt. */
export function injectArtifactsPrompt(preprompt?: string): string {
	const base = preprompt?.trim();
	return base ? `${base}\n\n${ARTIFACTS_SYSTEM_PROMPT}` : ARTIFACTS_SYSTEM_PROMPT;
}

/**
 * Whether this turn carries the artifacts instructions: the effective default
 * is whether the model does tool calling at all — `supportsArtifacts` on the model entry,
 * when set, always wins (an explicit `false` stays off even for a
 * tool-capable model), and the per-user override wins over that in both
 * directions. The fallback reads the model's own *capability*
 * (`supportsTools`), not whether tools happen to be enabled for this
 * particular turn (`forceTools` can turn tools off without making the model
 * any less tool-capable) — a tool-capable model still defaults to artifacts
 * on when its tools are off this turn, just rendered in tags instead of the
 * tool (`artifactsModeForTurn` below). Single source of truth for both the
 * system-prompt assembly (`resolvePreprompt`) and the tool loop, which needs
 * to know the same answer to place the artifact/tool rule next to the tool
 * guidance.
 */
export function artifactsEnabledForTurn(input: {
	artifactsOverride?: boolean;
	supportsArtifacts?: boolean;
	/** The model's own tool-calling capability — the fallback once neither
	 * the model entry nor the user says otherwise. */
	supportsTools?: boolean;
}): boolean {
	return input.artifactsOverride ?? input.supportsArtifacts ?? input.supportsTools ?? false;
}

/**
 * One-sentence restatement of the artifact/tool rule for the tool preprompt.
 * The full instruction lives in {@link ARTIFACTS_SYSTEM_PROMPT} (buried in
 * the conversation preprompt, after the tool guidance in the merged system
 * message), so a turn that offers tools repeats the rule where the model
 * reads the tool list — both together, not pages apart.
 *
 * Tags mode only. In tool mode the model must never write tags, so this is
 * replaced by {@link ARTIFACT_TOOL_POINTER}.
 */
export const ARTIFACT_TOOL_RULE =
	"Never call a tool in the step that creates or edits an artifact: emit the artifact first, use tools in a later turn.";

/** Per-model artifact surface: the `artifact` tool, or inline `<artifact>` tags. */
export type ArtifactsMode = "tool" | "tags";

/**
 * Which artifact surface this turn uses. An explicit per-model `artifactsMode`
 * wins; otherwise `"tool"` when artifacts are enabled for the turn and tools
 * are enabled too, else `"tags"`.
 */
export function artifactsModeForTurn(input: {
	artifactsOverride?: boolean;
	supportsArtifacts?: boolean;
	/** The model's own tool-calling capability, forwarded to
	 * `artifactsEnabledForTurn`'s default — not this turn's effective state. */
	supportsTools?: boolean;
	/** Effective tool-calling for the turn (`forceTools ?? supportsTools`), which
	 * decides tool-vs-tags mode once artifacts are known to be on. */
	toolsEnabled?: boolean;
	/** Explicit per-model override; presets may set one. */
	artifactsMode?: ArtifactsMode;
}): ArtifactsMode {
	if (input.artifactsMode === "tool" || input.artifactsMode === "tags") return input.artifactsMode;
	if (!artifactsEnabledForTurn(input)) return "tags";
	return input.toolsEnabled ? "tool" : "tags";
}

/**
 * One-line pointer shown next to the tool guidance in tool mode, where the
 * full contract lives on the tool description and the model must never write
 * tags. Tags mode shows {@link ARTIFACT_TOOL_RULE} instead.
 */
export const ARTIFACT_TOOL_POINTER =
	"Use the artifact tool to create or edit artifacts; never emit <artifact> tags directly.";

/**
 * The tool description in tool mode. Carries what the tag grammar used to:
 * when to make an artifact, the types, the sandbox allow/block list, deliver
 * first (never followed by `ask_user_question` in the same step), and that
 * earlier artifacts appear as `<artifact>` blocks to change with
 * update/rewrite, never by writing tags.
 */
export const ARTIFACT_TOOL_GUIDANCE =
	`When to make an artifact: substantial, self-contained content (apps, pages, components, documents, diagrams, longer code) the user is likely to edit, iterate on, or reuse — over ~15 lines. Do NOT use it for short snippets, explanations, lists, or answers that depend on the conversation context; keep those in your normal reply. ` +
	`Types: "html" (a complete self-contained page with inline CSS/JS; script sources from cdn.tailwindcss.com, unpkg.com and cdn.jsdelivr.net are allowed, any other host is blocked), "react" (a single React function component with export default; hooks without imports, Tailwind classes, no other libraries), "svg" (an SVG image with an <svg> root), "mermaid" (a Mermaid diagram), "code" (any language; set language="..."; Python cells auto-run in the user's browser via Pyodide, other languages are highlighted only), "markdown" (a formatted document, the native document; supports $inline$ and $$display$$ LaTeX like chat messages, and code blocks in language mermaid drawn as diagrams), "table" (tabular data as CSV with a header row; the user can sort, filter, edit and export it to Excel), "slides" (a slide deck: Markdown with slides separated by a line of --- and "Note:" for notes is the default; HTML <section> slides with your own CSS and notes in <aside class="notes"> only when the user explicitly asks for something interactive, animated or like a web page; load the slides skill, if available, before writing one). ` +
	`${DOCUMENT_ROUTING_RULE} ` +
	`A picture in a "markdown" document is ![alt](name) of a file of this chat (generated, attached or made by code; a bare name, /mnt/data/<name> or /mnt/output/<name>; PNG, JPEG, GIF, WebP or AVIF; a web address does not work there, the picture must be a file of the chat first). It is stored as ![alt](cerea-file:HASH): keep those references exactly when you change the document. A placed picture stays as it was; to show a newer version of the file, place it by name again. ` +
	`Sandbox: live previews (html/react) run in a sandboxed iframe with no same-origin access — localStorage, sessionStorage and cookies are unavailable and throw; keep state in in-memory JS variables. Allowed: pointer lock (request in a click handler), fullscreen, device motion/orientation sensors (request permission from a tap where defined), gamepad input, clipboard writes, media autoplay. Blocked — never build features depending on them: popups (window.open returns null), file downloads, camera, microphone, geolocation, alert/confirm/prompt (silent no-ops; render status with in-page UI). ` +
	`Deliver first: briefly tell the user what you built or changed in plain text, and never follow an artifact call with ask_user_question in the same step — deliver, and let the user reply in chat. ` +
	`Earlier artifact operations appear in the history as one-line notes without content; the current version of the artifacts in use is in <current_artifacts> after the last message. ` +
	`To change an artifact use update and touch only what needs to change (a slide, a section; old_str must occur exactly once in the latest version, copied verbatim); use rewrite only when the user asks for a fresh version or most of the content changes, never to make a small edit. All your changes to an artifact in one reply are one version; the next reply starts a new one. ` +
	`To see an artifact or an earlier version, call read (identifier, optional version) instead of reconstructing it from memory. Never write artifact tags yourself.`;
