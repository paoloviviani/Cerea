package acp

import (
	"encoding/json"
	"strings"
	"testing"
)

// goose exports a whole session, pictures included, as one line.
func TestALongAnswerIsReadWhole(t *testing.T) {
	long := strings.Repeat("x", 20<<20)
	body, _ := json.Marshal(map[string]string{"text": long})
	got := 0
	c := newRPCConn(nil, nil, func(_ string, params json.RawMessage) {
		var m struct{ Text string }
		_ = json.Unmarshal(params, &m)
		got += len(m.Text)
	}, t.Logf)
	line := `{"jsonrpc":"2.0","method":"m","params":` + string(body) + "}\n"
	c.readLoop(strings.NewReader(line + line))
	if got != 2*len(long) || c.err != nil {
		t.Errorf("read %d bytes of %d: %v", got, 2*len(long), c.err)
	}
}
