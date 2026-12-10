package extensions

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strconv"
	"sync"
)

const (
	maxRPCLine    = 16 << 20
	stderrLineCap = 2000
	stderrTailCap = 4096
)

var errConnClosed = errors.New("plugin rpc connection closed")

type rpcError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

func (e *rpcError) Error() string {
	return fmt.Sprintf("plugin rpc error %d: %s", e.Code, e.Message)
}

type wireMsg struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type rpcResp struct {
	result json.RawMessage
	err    *rpcError
}

type rpcConn struct {
	r        io.Reader
	w        io.Writer
	wmu      sync.Mutex
	onNotify func(method string, params json.RawMessage)
	done     chan struct{}

	mu      sync.Mutex
	nextID  int64
	pending map[int64]chan rpcResp
	err     error
}

func newRPCConn(r io.Reader, w io.Writer, onNotify func(string, json.RawMessage)) *rpcConn {
	return &rpcConn{
		r:        r,
		w:        w,
		onNotify: onNotify,
		done:     make(chan struct{}),
		pending:  make(map[int64]chan rpcResp),
	}
}

func (c *rpcConn) serve(endErr func(error) error) {
	err := c.readLoop()
	if endErr != nil {
		err = endErr(err)
	} else if err == nil {
		err = errConnClosed
	}
	c.shutdown(err)
}

func (c *rpcConn) readLoop() error {
	sc := bufio.NewScanner(c.r)
	sc.Buffer(make([]byte, 0, 64<<10), maxRPCLine)
	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) == 0 {
			continue
		}
		var m wireMsg
		if err := json.Unmarshal(line, &m); err != nil {
			slog.Debug("plugin: skipping non-JSON stdout line", "bytes", len(line))
			continue
		}
		c.dispatch(m)
	}
	if err := sc.Err(); err != nil {
		if errors.Is(err, bufio.ErrTooLong) {
			return fmt.Errorf("%w: message exceeds 16 MiB line limit", ErrWorkerFailed)
		}
		return err
	}
	return nil
}

func (c *rpcConn) dispatch(m wireMsg) {
	switch {
	case m.Method != "" && len(m.ID) > 0:
		_ = c.write(wireMsg{
			JSONRPC: "2.0",
			ID:      m.ID,
			Error:   &rpcError{Code: -32601, Message: "method not supported by host"},
		})
	case m.Method != "":
		if c.onNotify != nil {
			c.onNotify(m.Method, m.Params)
		}
	case len(m.ID) > 0:
		id, err := strconv.ParseInt(string(m.ID), 10, 64)
		if err != nil {
			return
		}
		c.mu.Lock()
		ch := c.pending[id]
		delete(c.pending, id)
		c.mu.Unlock()
		if ch != nil {
			ch <- rpcResp{result: m.Result, err: m.Error}
		}
	}
}

func (c *rpcConn) call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	c.mu.Lock()
	if c.err != nil {
		err := c.err
		c.mu.Unlock()
		return nil, err
	}
	c.nextID++
	id := c.nextID
	ch := make(chan rpcResp, 1)
	c.pending[id] = ch
	c.mu.Unlock()

	rawParams, err := marshalParams(params)
	if err == nil {
		idRaw := json.RawMessage(strconv.FormatInt(id, 10))
		err = c.write(wireMsg{JSONRPC: "2.0", ID: idRaw, Method: method, Params: rawParams})
	}
	if err != nil {
		c.forget(id)
		return nil, err
	}

	select {
	case resp := <-ch:
		if resp.err != nil {
			return nil, fmt.Errorf("%w: %s", ErrWorkerFailed, resp.err.Error())
		}
		return resp.result, nil
	case <-ctx.Done():
		c.forget(id)
		return nil, ctx.Err()
	case <-c.done:
		return nil, c.Err()
	}
}

func (c *rpcConn) notify(method string, params any) error {
	rawParams, err := marshalParams(params)
	if err != nil {
		return err
	}
	return c.write(wireMsg{JSONRPC: "2.0", Method: method, Params: rawParams})
}

func (c *rpcConn) forget(id int64) {
	c.mu.Lock()
	delete(c.pending, id)
	c.mu.Unlock()
}

func (c *rpcConn) shutdown(err error) {
	if err == nil {
		err = errConnClosed
	}
	c.mu.Lock()
	if c.err != nil {
		c.mu.Unlock()
		return
	}
	c.err = err
	c.pending = make(map[int64]chan rpcResp)
	close(c.done)
	c.mu.Unlock()
}

func (c *rpcConn) Err() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.err
}

func (c *rpcConn) write(m wireMsg) error {
	line, err := json.Marshal(m)
	if err != nil {
		return err
	}
	line = append(line, '\n')
	c.wmu.Lock()
	defer c.wmu.Unlock()
	if _, err := c.w.Write(line); err != nil {
		return fmt.Errorf("%w: %v", ErrWorkerFailed, err)
	}
	return nil
}

func marshalParams(params any) (json.RawMessage, error) {
	if params == nil {
		return nil, nil
	}
	if raw, ok := params.(json.RawMessage); ok {
		return raw, nil
	}
	return json.Marshal(params)
}
