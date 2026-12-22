// The test site, served under two names (a.test and b.test) so that a frame is cross-origin.
import http from "node:http";

const page = (title, body) =>
	`<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

export function startSite() {
	let port = 0;
	const server = http.createServer((req, res) => {
		const url = new URL(req.url, `http://a.test:${port}`);
		const send = (html, headers = {}) => {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers });
			res.end(html);
		};
		switch (url.pathname) {
			case "/":
				return send(
					page(
						"Form",
						`<h1>Test form</h1><p id="msg"></p>
<label>Name <input id="name" type="text"></label>
<label>Colour <select id="colour"><option value="red">Red</option><option value="green">Green</option></select></label>
<button id="count" onclick="document.getElementById('n').textContent=++window.n">Count up</button> <span id="n">0</span>
<script>window.n=0;console.log('hello from the page')</script>
<p><a href="/second" target="_blank">Open second page in a new tab</a></p>
<p><button onclick="window.open('/popup','p','width=420,height=320')">Open popup</button></p>
<p><button onclick="setTimeout(()=>{const p=document.createElement('p');p.textContent='Loaded later';document.body.append(p)},300)">Load later</button></p>
<p><button onclick="alert('An alert')">Alert</button></p>
<p><button onmouseenter="this.textContent='Hovered'">Hover me</button></p>
<p><input type="file" aria-label="File"></p>
<iframe title="other" src="http://b.test:${port}/frame" width="300" height="120"></iframe>`
					),
					{ "set-cookie": "secret=HTTPONLYSECRET; HttpOnly; Path=/" }
				);
			case "/frame":
				return send(
					page(
						"Frame",
						`<p>Inside the other site</p><button onclick="this.textContent='Frame clicked'">Frame button</button>`
					)
				);
			case "/drag":
				return send(
					page(
						"Drag",
						`<div id="src" draggable="true" style="width:60px;height:30px;background:#ccc">Drag me</div>
<div id="dst" style="width:120px;height:60px;border:1px solid" ondragover="event.preventDefault()" ondrop="this.textContent='Dropped'">Drop here</div>`
					)
				);
			case "/second":
				return send(page("Second page", "<h1>Second page</h1>"));
			case "/popup":
				return send(page("Popup page", "<h1>Popup page</h1>"));
			default:
				res.statusCode = 404;
				res.end("not found");
		}
	});
	return new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => {
			port = server.address().port;
			resolve({
				port,
				a: `http://a.test:${port}`,
				b: `http://b.test:${port}`,
				close: () => {
					server.closeAllConnections();
					server.close();
				},
			});
		})
	);
}
