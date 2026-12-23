package main

import (
	"encoding/base64"
	"testing"
)

// The sentence is read by servers that predate details.received, so both are held.
func TestFilesUploadChunkOffsetSaysWhereItStands(t *testing.T) {
	mc, wsID, _, _ := writeMachine(t, freshEnrollPolicy())
	res, operr := callOp(t, mc, "files.upload.begin", map[string]any{"workspaceId": wsID, "dir": ".", "path": "x.bin", "size": 4})
	if operr != nil {
		t.Fatalf("begin: %+v", operr)
	}
	id := res.(map[string]any)["uploadId"].(string)
	chunk := map[string]any{"uploadId": id, "offset": 0, "content": base64.StdEncoding.EncodeToString([]byte("ab"))}
	if _, operr := callOp(t, mc, "files.upload.chunk", chunk); operr != nil {
		t.Fatalf("chunk: %+v", operr)
	}
	_, operr = callOp(t, mc, "files.upload.chunk", chunk)
	if operr == nil || operr.Code != "invalid" || operr.Message != "chunk offset 0, expected 2" {
		t.Fatalf("repeated chunk = %+v", operr)
	}
	details, _ := operr.Details.(map[string]any)
	if details["received"] != int64(2) {
		t.Errorf("details = %+v, want received 2", operr.Details)
	}
}
