<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import { requireAuthUser } from "$lib/utils/auth";
	import { fileMatchesAllowlist } from "$lib/utils/mimeMatch";
	import {
		attachmentsTotalFit,
		isAudioAttachmentMime,
		maxAttachmentBytesFor,
	} from "$lib/constants/mime";
	import LucideImage from "~icons/lucide/image";

	interface Props {
		// import EosIconsLoading from "~icons/eos-icons/loading";
		files: File[];
		mimeTypes?: string[];
		onDrag?: boolean;
		onDragInner?: boolean;
		/** What the drop line says. Chat's own wording is the default; the
		 * agent composer, whose target is a session and not a chat, says so. */
		label?: string;
	}

	let {
		files = $bindable(),
		mimeTypes = [],
		onDrag = $bindable(false),
		onDragInner = $bindable(false),
		label = m["chat.dropzone.label"](),
	}: Props = $props();

	async function dropHandle(event: DragEvent) {
		event.preventDefault();
		if (!requireAuthUser() && event.dataTransfer && event.dataTransfer.items) {
			// Use DataTransferItemList interface to access the file(s)
			if (files.length > 0) {
				files = [];
			}
			if (event.dataTransfer.items[0].kind === "file") {
				for (let i = 0; i < event.dataTransfer.items.length; i++) {
					const file = event.dataTransfer.items[i].getAsFile();

					if (file) {
						// check if the file matches the mimeTypes
						// else abort
						if (!fileMatchesAllowlist(file, mimeTypes)) {
							setErrorMsg(
								m["chat.dropzone.bad_type"]({ allowed: mimeTypes.join(", "), type: file.type })
							);
							files = [];
							return;
						}

						// if the file is past its limit (25 MB audio, 30 MB the rest) abort
						if (file.size > maxAttachmentBytesFor(file.type, file.name)) {
							setErrorMsg(
								isAudioAttachmentMime(file.type, file.name)
									? m["chat.audio.too_long"]({ name: file.name })
									: m["chat.dropzone.too_big"]()
							);
							files = [];
							return;
						}

						// the files of one message together must fit the request body
						if (!attachmentsTotalFit([...files, file].map((f) => f.size))) {
							setErrorMsg(m["chat.dropzone.total_too_big"]());
							return;
						}

						// add the file to the files array
						files = [...files, file];

						// Tools removed: no settings update for document parser
					}
				}
				onDrag = false;
			}
		}
	}

	function setErrorMsg(errorMsg: string) {
		onDrag = false;
		alert(errorMsg);
	}
</script>

<div
	id="dropzone"
	role="form"
	ondrop={dropHandle}
	ondragenter={() => (onDragInner = true)}
	ondragleave={() => (onDragInner = false)}
	ondragover={(e) => {
		e.preventDefault();
	}}
	class="relative flex h-28 w-full max-w-4xl flex-col items-center justify-center gap-1 rounded-xl border-2 border-dotted {onDragInner
		? 'border-accent bg-accent-subtle! text-accent *:pointer-events-none'
		: 'bg-sunken text-ink-faint'}"
>
	<LucideImage class="text-xl" />
	<p>{label}</p>
</div>
