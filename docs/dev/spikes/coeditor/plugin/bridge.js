(function (window) {
  var pm = location.pathname.match(/\/r\/([^/]+)\/w\/([^/]+)\//), room = decodeURIComponent(pm[1]), who = decodeURIComponent(pm[2]);
  var ws, ready = false;
  function send(o) { try { ws.send(JSON.stringify(o)); } catch (e) {} }
  window.Asc.plugin.init = function () {
    ws = new WebSocket('ws://127.0.0.1:9211/bus?room=' + encodeURIComponent(room) + '&who=' + encodeURIComponent(who));
    ws.onopen = function () { ready = true; send({ reply: true, id: 'hello', result: { who: who, hasCallCommand: typeof Asc.plugin.callCommand, keys: Object.keys(Asc.plugin).slice(0, 60) } }); };
    ws.onmessage = function (m) {
      var msg = JSON.parse(m.data), t0 = Date.now();
      // msg.code is a function body; msg.scope is passed through Asc.scope
      try {
        Asc.scope = msg.scope || {};
        var fn = new Function(msg.code);
        var cb = function (res) { send({ reply: true, id: msg.id, result: res, tPlugin: Date.now(), tRecv: t0, tSent: msg.via }); };
        if (msg.kind === 'method') Asc.plugin.executeMethod(msg.method, msg.args || [], cb);
        else Asc.plugin.callCommand(fn, false, true, cb);
      } catch (e) { send({ reply: true, id: msg.id, error: String(e) }); }
    };
  };
  window.Asc.plugin.button = function () {};
})(window);
