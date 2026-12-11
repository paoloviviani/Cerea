# Writing text on a PDF without form fields

If the PDF has **no form fields** (a scanned or printed form, or blanks that
are only drawn lines), `fill_form` can't fill it, but `doc_edit` can write on the page:
`place_text({items: [{page, x, y, text, size?, font?}]})`. Say there are no fields, then:

- read the text lines of `doc_outline` (`x`, `y` is the baseline start, `w` the estimated width) and put each
  value next to its label: `x` a little past the label's `x + w` (or on the blank line), `y` the label's `y` plus
  about 1 point; size 9 to 11 unless the blank is small. Look at the form with `look_doc` first when the blanks
  are not obvious from the text;
- **never estimate positions by eye from `look_doc`.** On a **scan** (a page that is only an image),
  `doc_outline` gives `skew_deg` (the tilt, counter-clockwise) and `rules` (the blank lines, `x1, y1` to
  `x2, y2` in points): write each value with `along: [x1, y1, x2, y2]` on its rule (add `fit: true` to shrink
  a long value to the line), or `rotate` set to `skew_deg` where there is no rule, one item per value, so the
  text follows the printed line instead of stepping across it. Check one blank at a time with `look_doc`
  and `region: {x, y, width, height}` (a zoomed area), or `grid: true` to read positions in points;
- call `place_text` once with all the items (it cannot be combined with `fill_form` and is refused on a PDF
  that has fields, unless `allow_on_form: true` is given to add text the fields do not cover);
- **check with `look_doc`** and adjust. To correct misplaced text, do not place more text on top of it: call
  `doc_edit` with `version` set to the version before the placement (`file_versions` in `doc_outline` lists
  them), and place again with the corrected positions (the result lists each item and whether it was found at
  its position);
- positions are in the page's own space, not the picture's: on a **rotated** page (`rotation` in the page's
  entry) compare with the `lines` positions, not with what `look_doc` shows, and a page whose visible area is
  cropped says where it starts (`origin_x`, `origin_y`); `place_text` refuses a rotated page's item that is not
  next to a listed line;
- text is limited to Western European characters, as above;
- **doc tools first, the sandbox only for what they cannot do.** `fill_form` and `place_text` (with `along` or
  `rotate`) are always the first choice. Only for what they cannot do (a tick or mark in a printed box, an
  image or signature picture, shapes, non-Western-European text, or an item `place_text` refuses for a reason
  other than safety) draw an overlay with `reportlab`, merge it with `pypdf` onto the **current version** and
  save it as `/mnt/output/<the same name>` (only `/mnt/output` is stored): it becomes the next version, and the original stays. They are preinstalled on the server runner; in the browser runner install them first (Setup in SKILL.md). Check the result with `look_doc` (`region` or `grid`). **Never in the sandbox:** a signed PDF
  (the tools refuse it, and the sandbox is not a way around that), filling real form fields by drawing over
  them, rebuilding the form, or flattening unasked.
