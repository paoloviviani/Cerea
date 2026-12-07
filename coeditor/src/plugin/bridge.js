/* The plugin's only job: take a typed operation from the service and run the matching function. */
(function (window) {
	var match = location.pathname.match(/\/plugin\/([^/]+)\//);
	var room = match ? decodeURIComponent(match[1]) : "";
	var ws;
	function send(o) {
		try {
			ws.send(JSON.stringify(o));
		} catch (e) {}
	}
	window.Asc.plugin.init = function () {
		ws = new WebSocket("ws://" + location.host + "/bus?room=" + encodeURIComponent(room));
		ws.onopen = function () {
			send({ hello: true });
		};
		ws.onmessage = function (message) {
			var msg;
			try {
				msg = JSON.parse(message.data);
			} catch (e) {
				return;
			}
			var fn = Object.prototype.hasOwnProperty.call(window.CEREA_OPS, msg.op)
				? window.CEREA_OPS[msg.op]
				: null;
			if (!fn) return send({ id: msg.id, error: "unknown operation" });
			try {
				Asc.scope = msg.args || {};
				Asc.plugin.callCommand(fn, false, true, function (result) {
					if (typeof result === "string" && result.indexOf("ERR ") === 0) {
						send({ id: msg.id, error: result.slice(4, 300) });
					} else {
						send({ id: msg.id, result: result === undefined ? null : result });
					}
				});
			} catch (e) {
				send({ id: msg.id, error: String(e).slice(0, 300) });
			}
		};
	};
	window.Asc.plugin.button = function () {};
})(window);
