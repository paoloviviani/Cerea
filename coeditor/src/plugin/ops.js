/*
 * The fixed set of operations the assistant's participant can run inside the editor (ADR 0135).
 * Each is a function body handed to `Asc.plugin.callCommand`, which runs it in the editor's own
 * context with the arguments in `Asc.scope`: nothing else is ever evaluated, and the service
 * validates every argument before it reaches here. The recipes are the ones tried against the
 * Euro-Office v9.3.8 build (docs/dev/euro-office.md): `SearchAndReplace` does nothing with two
 * participants, so a replacement is Search, Delete, AddText; a replacement writes the new text
 * after the old range is deleted (the range grows otherwise). Document edits run with this
 * participant's own track flag (`asc_SetLocalTrackRevisions`: "for me", private to this session, no
 * message to the user) set to what the call asks for; where the editor has no such call, the
 * document-wide flag is set and put back in the same synchronous call (the user then sees "Cerea
 * assistant disabled Track Changes for everyone").
 */
(function (global) {
	var OPS = {
		// --- Word ---
		replace: function () {
			var doc = Api.GetDocument();
			var was = doc.IsTrackRevisions();
			var local = typeof Api.asc_SetLocalTrackRevisions === "function";
			if (local) Api.asc_SetLocalTrackRevisions(!!Asc.scope.track);
			else doc.SetTrackRevisions(!!Asc.scope.track);
			try {
				var found = doc.Search(Asc.scope.find);
				var count = found.length;
				if (Asc.scope.first && count) {
					found[0].Delete();
					found[0].AddText(Asc.scope.replace, "after");
					return 1;
				}
				for (var i = count - 1; i >= 0; i--) {
					found[i].Delete();
					found[i].AddText(Asc.scope.replace, "after");
				}
				return count;
			} catch (e) {
				return "ERR " + e;
			} finally {
				if (!local) doc.SetTrackRevisions(was);
			}
		},
		insert_after: function () {
			var doc = Api.GetDocument();
			var was = doc.IsTrackRevisions();
			var local = typeof Api.asc_SetLocalTrackRevisions === "function";
			if (local) Api.asc_SetLocalTrackRevisions(!!Asc.scope.track);
			else doc.SetTrackRevisions(!!Asc.scope.track);
			try {
				var n = doc.GetElementsCount();
				var want = String(Asc.scope.anchor).trim();
				for (var i = 0; i < n; i++) {
					var el = doc.GetElement(i);
					if (el.GetClassType() === "paragraph" && el.GetText().trim() === want) {
						el.InsertParagraph(Asc.scope.text, "after", true);
						return 1;
					}
				}
				return 0;
			} catch (e) {
				return "ERR " + e;
			} finally {
				if (!local) doc.SetTrackRevisions(was);
			}
		},
		table_cell: function () {
			var doc = Api.GetDocument();
			var was = doc.IsTrackRevisions();
			var local = typeof Api.asc_SetLocalTrackRevisions === "function";
			if (local) Api.asc_SetLocalTrackRevisions(!!Asc.scope.track);
			else doc.SetTrackRevisions(!!Asc.scope.track);
			try {
				var n = doc.GetElementsCount();
				var seen = -1;
				for (var i = 0; i < n; i++) {
					var el = doc.GetElement(i);
					if (el.GetClassType() !== "table") continue;
					seen++;
					if (seen !== Asc.scope.table) continue;
					var content = el.GetCell(Asc.scope.row, Asc.scope.col).GetContent();
					var p = content.GetElement(0);
					var old = p.GetText();
					if (Asc.scope.track && old) {
						// A removal through RemoveAllElements is not tracked; deleting the found text is.
						var hit = p.Search(old);
						if (hit && hit.length) hit[0].Delete();
					} else {
						p.RemoveAllElements();
					}
					p.AddText(Asc.scope.text);
					return 1;
				}
				return 0;
			} catch (e) {
				return "ERR " + e;
			} finally {
				if (!local) doc.SetTrackRevisions(was);
			}
		},
		comment: function () {
			try {
				var doc = Api.GetDocument();
				var found = doc.Search(Asc.scope.find);
				if (!found.length) return 0;
				found[0].AddComment(Asc.scope.text, "Cerea assistant", Asc.scope.uid);
				return 1;
			} catch (e) {
				return "ERR " + e;
			}
		},
		read_word: function () {
			try {
				var doc = Api.GetDocument();
				var out = [];
				var n = doc.GetElementsCount();
				for (var i = 0; i < n; i++) {
					var el = doc.GetElement(i);
					var type = el.GetClassType();
					if (type === "paragraph") {
						out.push(el.GetText());
					} else if (type === "table") {
						// A table reads as one line per row, cells separated by a tab.
						var rows = el.GetRowsCount();
						for (var r = 0; r < rows; r++) {
							var row = el.GetRow(r);
							var cells = [];
							for (var c = 0; c < row.GetCellsCount(); c++) {
								var content = row.GetCell(c).GetContent();
								var parts = [];
								for (var k = 0; k < content.GetElementsCount(); k++) {
									var inner = content.GetElement(k);
									if (inner.GetText) parts.push(inner.GetText().replace(/[\r\n]+$/, ""));
								}
								cells.push(parts.join(" "));
							}
							out.push("[table] " + cells.join("\t"));
						}
					} else {
						out.push("[" + type + "]");
					}
				}
				return out;
			} catch (e) {
				return "ERR " + e;
			}
		},
		// --- Excel ---
		set_cell: function () {
			try {
				var sheet = Asc.scope.sheet ? Api.GetSheet(Asc.scope.sheet) : Api.GetActiveSheet();
				if (!sheet) return 0;
				sheet.GetRange(Asc.scope.cell).SetValue(Asc.scope.value);
				return 1;
			} catch (e) {
				return "ERR " + e;
			}
		},
		read_cell: function () {
			try {
				var sheet = Asc.scope.sheet ? Api.GetSheet(Asc.scope.sheet) : Api.GetActiveSheet();
				if (!sheet) return null;
				var range = sheet.GetUsedRange();
				var rows = range.GetRowsCount();
				var cols = range.GetColsCount();
				var out = [];
				for (var r = 0; r < rows; r++) {
					var row = [];
					for (var c = 0; c < cols; c++) row.push(range.GetCells(r + 1, c + 1).GetText());
					out.push(row);
				}
				return out;
			} catch (e) {
				return "ERR " + e;
			}
		},
		// --- PowerPoint ---
		set_slide_text: function () {
			try {
				var slide = Api.GetPresentation().GetSlideByIndex(Asc.scope.slide);
				if (!slide) return 0;
				var shapes = slide.GetAllShapes();
				var shape = shapes[Asc.scope.shape];
				if (!shape) return 0;
				var content = shape.GetDocContent();
				content.RemoveAllElements();
				content.GetElement(0).AddText(Asc.scope.text);
				return 1;
			} catch (e) {
				return "ERR " + e;
			}
		},
		read_slide: function () {
			try {
				var pres = Api.GetPresentation();
				var count = pres.GetSlidesCount();
				var out = [];
				for (var i = 0; i < count; i++) {
					var shapes = pres.GetSlideByIndex(i).GetAllShapes();
					var texts = [];
					for (var j = 0; j < shapes.length; j++) {
						var content = shapes[j].GetDocContent();
						texts.push(content ? content.GetElement(0).GetText() : "");
					}
					out.push(texts);
				}
				return out;
			} catch (e) {
				return "ERR " + e;
			}
		},
	};
	global.CEREA_OPS = OPS;
})(window);
