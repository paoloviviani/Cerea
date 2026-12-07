// Edit operations as callCommand bodies. track: true => tracked changes under the session identity.
const wrap = (track, body) => `var doc=Api.GetDocument(); var was=doc.IsTrackRevisions(); doc.SetTrackRevisions(${track ? 'true' : 'false'}); try { ${body} } catch(e){ return "ERR "+e+" "+(e.stack||"").slice(0,200); } finally { doc.SetTrackRevisions(was); }`;
export const ops = {
  replace: (track) => wrap(track, `var r=doc.Search(Asc.scope.find); var n=r.length; for (var i=n-1;i>=0;i--){ var x=r[i]; x.Delete(); x.AddText(Asc.scope.repl,"after"); } return n;`),
  insertAfterHeading: (track) => wrap(track, `var n=doc.GetElementsCount(); for (var i=0;i<n;i++){ var e=doc.GetElement(i); if (e.GetClassType()==="paragraph" && e.GetText().trim()===Asc.scope.heading){ e.InsertParagraph(Asc.scope.text,"after",true); return i; } } return -1;`),
  tableCell: (track) => wrap(track, `var n=doc.GetElementsCount(); for (var i=0;i<n;i++){ var e=doc.GetElement(i); if (e.GetClassType()==="table"){ var c=e.GetCell(Asc.scope.row,Asc.scope.col); var p=c.GetContent().GetElement(0); p.RemoveAllElements(); p.AddText(Asc.scope.text); return i; } } return -1;`),
  comment: () => `var doc=Api.GetDocument(); var r=doc.Search(Asc.scope.find); if(!r.length) return -1; r[0].AddComment(Asc.scope.text, Asc.scope.author||"Cerea assistant", Asc.scope.uid||"cerea-assistant"); return r.length;`,
  readText: () => `var doc=Api.GetDocument(); var out=[]; var n=doc.GetElementsCount(); for (var i=0;i<n;i++){ var e=doc.GetElement(i); var t=e.GetClassType(); out.push(t==="paragraph"? e.GetText(): "["+t+"]"+(e.GetText? e.GetText():"")); } return out;`,
  isTrack: () => `return Api.GetDocument().IsTrackRevisions()`,
};
