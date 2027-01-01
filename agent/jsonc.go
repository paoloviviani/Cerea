package main

// Just enough of JSON with comments to add or take out one member of a file of
// the user's and leave every other byte as it was (usertools.go).

import (
	"encoding/json"
	"errors"
	"strings"
)

type jsoncObject struct {
	open    int // the offset of '{'
	members []jsoncMember
}

type jsoncMember struct {
	key        string
	start, end int // from the key to the end of the value
	value      []byte
	child      *jsoncObject // set when the value is an object
}

func (o *jsoncObject) named(key string) []jsoncMember {
	for _, m := range o.members {
		if m.key == key {
			return []jsoncMember{m}
		}
	}
	return nil
}

func (o *jsoncObject) object(key string) *jsoncObject {
	if m := o.named(key); m != nil {
		return m[0].child
	}
	return nil
}

// repeats says a key is there twice in the object or one inside it.
func (o *jsoncObject) repeats() bool {
	if o == nil {
		return false
	}
	seen := map[string]bool{}
	for _, m := range o.members {
		if seen[m.key] || m.child.repeats() {
			return true
		}
		seen[m.key] = true
	}
	return false
}

// text is a string member's value, "" for anything else.
func (o *jsoncObject) text(key string) string {
	var s string
	if m := o.named(key); m != nil {
		_ = json.Unmarshal(m[0].value, &s)
	}
	return s
}

// insert writes member first in the object.
func (o *jsoncObject) insert(body []byte, member string) []byte {
	sep := ""
	if len(o.members) > 0 {
		sep = ","
	}
	at := o.open + 1
	return append(append(append([]byte{}, body[:at]...), "\n  "+member+sep...), body[at:]...)
}

// cut takes the member out, with the comma that went with it.
func (m jsoncMember) cut(body []byte) []byte {
	start, end := m.start, m.end
	if next := skipJSONC(body, end); next < len(body) && body[next] == ',' {
		end = next + 1
		for start > 0 && (body[start-1] == ' ' || body[start-1] == '\t') {
			start--
		}
		if start > 0 && body[start-1] == '\n' {
			start--
		}
	} else if i := strings.LastIndexByte(string(body[:start]), ','); i >= 0 && skipJSONC(body, i+1) == start {
		start = i
	}
	return append(append([]byte{}, body[:start]...), body[end:]...)
}

// skipJSONC is the offset of the next byte that is not space or comment.
func skipJSONC(b []byte, i int) int {
	for i < len(b) {
		switch {
		case b[i] == ' ' || b[i] == '\t' || b[i] == '\n' || b[i] == '\r':
			i++
		case strings.HasPrefix(string(b[i:min(i+2, len(b))]), "//"):
			for i < len(b) && b[i] != '\n' {
				i++
			}
		case strings.HasPrefix(string(b[i:min(i+2, len(b))]), "/*"):
			end := strings.Index(string(b[i+2:]), "*/")
			if end < 0 {
				return len(b)
			}
			i += end + 4
		default:
			return i
		}
	}
	return i
}

var errJSONC = errors.New("it is not JSON (with comments)")

// parseJSONC is the root object, nil for an empty file.
func parseJSONC(b []byte) (*jsoncObject, error) {
	i := skipJSONC(b, 0)
	if i == len(b) {
		return nil, nil
	}
	if b[i] != '{' {
		return nil, errJSONC
	}
	o, end, err := scanObject(b, i, 0)
	if err != nil || skipJSONC(b, end) != len(b) {
		return nil, errJSONC
	}
	return o, nil
}

// scanString is the offset after the string that starts at i.
func scanString(b []byte, i int) (int, error) {
	for j := i + 1; j < len(b); j++ {
		switch b[j] {
		case '\\':
			j++
		case '"':
			return j + 1, nil
		}
	}
	return 0, errJSONC
}

func scanValue(b []byte, i, depth int) (child *jsoncObject, end int, err error) {
	if i >= len(b) || depth > 64 {
		return nil, 0, errJSONC
	}
	switch b[i] {
	case '{':
		return scanObject(b, i, depth)
	case '"':
		end, err = scanString(b, i)
		return nil, end, err
	case '[':
		j := skipJSONC(b, i+1)
		for j < len(b) && b[j] != ']' {
			if _, j, err = scanValue(b, j, depth+1); err != nil {
				return nil, 0, err
			}
			if j = skipJSONC(b, j); j < len(b) && b[j] == ',' {
				j = skipJSONC(b, j+1)
			}
		}
		if j >= len(b) {
			return nil, 0, errJSONC
		}
		return nil, j + 1, nil
	}
	j := i
	for j < len(b) && !strings.ContainsRune(",}] \t\r\n/", rune(b[j])) {
		j++
	}
	if !json.Valid(b[i:j]) {
		return nil, 0, errJSONC
	}
	return nil, j, nil
}

func scanObject(b []byte, i, depth int) (*jsoncObject, int, error) {
	o := &jsoncObject{open: i}
	j := skipJSONC(b, i+1)
	for j < len(b) && b[j] != '}' {
		if b[j] != '"' {
			return nil, 0, errJSONC
		}
		m := jsoncMember{start: j}
		keyEnd, err := scanString(b, j)
		if err != nil || json.Unmarshal(b[j:keyEnd], &m.key) != nil {
			return nil, 0, errJSONC
		}
		colon := skipJSONC(b, keyEnd)
		if colon >= len(b) || b[colon] != ':' {
			return nil, 0, errJSONC
		}
		v := skipJSONC(b, colon+1)
		if m.child, m.end, err = scanValue(b, v, depth+1); err != nil {
			return nil, 0, err
		}
		m.value = b[v:m.end]
		o.members = append(o.members, m)
		if j = skipJSONC(b, m.end); j < len(b) && b[j] == ',' {
			j = skipJSONC(b, j+1)
		} else if j < len(b) && b[j] != '}' {
			return nil, 0, errJSONC
		}
	}
	if j >= len(b) {
		return nil, 0, errJSONC
	}
	return o, j + 1, nil
}

// plainJSON is b without its comments and trailing commas.
func plainJSON(b []byte) []byte {
	out := make([]byte, 0, len(b))
	for i := 0; i < len(b); {
		if j := skipJSONC(b, i); j > i {
			out, i = append(out, ' '), j
			continue
		}
		if b[i] == '"' {
			end, err := scanString(b, i)
			if err != nil {
				return append(out, b[i:]...)
			}
			out, i = append(out, b[i:end]...), end
			continue
		}
		if b[i] == ',' {
			if next := skipJSONC(b, i+1); next < len(b) && (b[next] == '}' || b[next] == ']') {
				i++
				continue
			}
		}
		out, i = append(out, b[i]), i+1
	}
	return out
}
