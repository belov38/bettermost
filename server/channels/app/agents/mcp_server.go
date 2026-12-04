// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

const (
	mcpServerName            = "bettermost-mcp"
	mcpServerVersion         = "1.0.0"
	mcpDefaultProtocolVer    = "2025-03-26"
	mcpCompatProtocolVer     = "2024-11-05"
	mcpMaxRequestBytes       = 1 << 20 // 1 MiB
	mcpMaxThreadPosts        = 100
	mcpDefaultThreadPosts    = 50
	mcpMaxChannelMessages    = 50
	mcpDefaultChannelMsgs    = 20
	mcpMaxSearchPosts        = 25
	mcpDefaultSearchPosts    = 10
	mcpMaxListChannels       = 100
	mcpDefaultListChannels   = 50

	jsonrpcCodeParseError     = -32700
	jsonrpcCodeInvalidRequest = -32600
	jsonrpcCodeMethodNotFound = -32601
	jsonrpcCodeInvalidParams  = -32602
)

var (
	ErrMCPForbidden = errors.New("mcp operation forbidden for owner user")
	ErrMCPNotFound  = errors.New("mcp resource not found")
)

// MCPPostSummary is a safe, compact post representation returned by Bettermost MCP tools.
type MCPPostSummary struct {
	ID        string   `json:"id"`
	ChannelID string   `json:"channel_id"`
	RootID    string   `json:"root_id,omitempty"`
	UserID    string   `json:"user_id"`
	Message   string   `json:"message"`
	CreateAt  int64    `json:"create_at"`
	FileIDs   []string `json:"file_ids,omitempty"`
}

// MCPChannelSummary is a safe channel representation returned by bettermost_list_channels.
type MCPChannelSummary struct {
	ID          string `json:"id"`
	TeamID      string `json:"team_id,omitempty"`
	Name        string `json:"name"`
	DisplayName string `json:"display_name"`
	Type        string `json:"type"`
	Purpose     string `json:"purpose,omitempty"`
	Header      string `json:"header,omitempty"`
}

// MCPUserProfile contains strictly non-sensitive profile fields (never password, email, MFA, or tokens).
type MCPUserProfile struct {
	ID        string `json:"id"`
	Username  string `json:"username"`
	FirstName string `json:"first_name,omitempty"`
	LastName  string `json:"last_name,omitempty"`
	Nickname  string `json:"nickname,omitempty"`
	Position  string `json:"position,omitempty"`
	IsBot     bool   `json:"is_bot"`
}

// MCPHost bridges MCP tools onto Bettermost App while enforcing owner_user_id permissions.
type MCPHost interface {
	GetThreadPostsForUser(rctx request.CTX, ownerUserID, rootPostID string, limit int) ([]MCPPostSummary, error)
	GetChannelMessagesForUser(rctx request.CTX, ownerUserID, channelID string, limit int) ([]MCPPostSummary, error)
	SearchPostsForUser(rctx request.CTX, ownerUserID, query, teamID string, limit int) ([]MCPPostSummary, error)
	ListChannelsForUser(rctx request.CTX, ownerUserID, teamID string, limit int) ([]MCPChannelSummary, error)
	GetUserProfile(rctx request.CTX, userID, username string) (*MCPUserProfile, error)
	PostThreadReply(rctx request.CTX, botUserID, channelID, rootPostID, message string, fileIDs []string) (*MCPPostSummary, error)
}

type MCPServerConfig struct {
	Store  store.AgentHarnessStore
	Signer *ScopedTokenSigner
	Host   MCPHost
	Logger mlog.LoggerIFace
}

// MCPServer implements a pure Go stdlib MCP Streamable HTTP (JSON-RPC 2.0) server
// mounted at POST /api/v4/harness/mcp and authenticated strictly via per-run bmrt_ tokens.
type MCPServer struct {
	cfg MCPServerConfig
}

func NewMCPServer(cfg MCPServerConfig) *MCPServer {
	return &MCPServer{cfg: cfg}
}

func (s *MCPServer) logger() mlog.LoggerIFace {
	if s.cfg.Logger != nil {
		return s.cfg.Logger
	}
	l, _ := mlog.NewLogger()
	return l
}

type jsonrpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type jsonrpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type jsonrpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *jsonrpcError   `json:"error,omitempty"`
}

type mcpToolDefinition struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

type mcpTextContent struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type mcpToolCallResult struct {
	Content []mcpTextContent `json:"content"`
	IsError bool             `json:"isError,omitempty"`
}

func writeJSONRPCResult(w http.ResponseWriter, id json.RawMessage, result any) {
	if len(id) == 0 {
		id = json.RawMessage("null")
	}
	resp := jsonrpcResponse{
		JSONRPC: "2.0",
		ID:      id,
		Result:  result,
	}
	data, _ := json.Marshal(resp)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func writeJSONRPCError(w http.ResponseWriter, id json.RawMessage, code int, message string) {
	if len(id) == 0 {
		id = json.RawMessage("null")
	}
	resp := jsonrpcResponse{
		JSONRPC: "2.0",
		ID:      id,
		Error: &jsonrpcError{
			Code:    code,
			Message: message,
		},
	}
	data, _ := json.Marshal(resp)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func mcpToolTextResult(v any) mcpToolCallResult {
	data, err := json.Marshal(v)
	if err != nil {
		return mcpToolErrorResult("failed to encode tool response")
	}
	return mcpToolCallResult{
		Content: []mcpTextContent{{Type: "text", Text: string(data)}},
	}
}

func mcpToolErrorResult(msg string) mcpToolCallResult {
	return mcpToolCallResult{
		Content: []mcpTextContent{{Type: "text", Text: msg}},
		IsError: true,
	}
}

// ServeHTTP handles POST /api/v4/harness/mcp JSON-RPC 2.0 requests.
func (s *MCPServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		WriteLocalizedAppError(w, r, "MCPServer.ServeHTTP", "api.agent_harness.invalid_input.app_error", http.StatusMethodNotAllowed)
		return
	}

	if s.cfg.Store == nil || s.cfg.Signer == nil || s.cfg.Host == nil {
		WriteLocalizedAppError(w, r, "MCPServer.ServeHTTP", "api.agent_harness.internal.app_error", http.StatusServiceUnavailable)
		return
	}

	rawToken := extractBearerToken(r.Header.Get("Authorization"))
	if rawToken == "" {
		WriteLocalizedAppError(w, r, "MCPServer.ServeHTTP", "api.agent_harness.scoped_token.missing.app_error", http.StatusUnauthorized)
		return
	}

	rctx := request.EmptyContext(s.logger()).WithContext(r.Context())
	verified, err := s.cfg.Signer.VerifyScopedRunToken(rctx, s.cfg.Store, rawToken, "")
	if err != nil {
		switch {
		case errors.Is(err, ErrScopedTokenInvalid), errors.Is(err, ErrScopedTokenExpired), errors.Is(err, ErrScopedTokenRevoked):
			WriteLocalizedAppError(w, r, "MCPServer.ServeHTTP", "api.agent_harness.scoped_token.invalid.app_error", http.StatusUnauthorized)
		case errors.Is(err, ErrScopedTokenScope), errors.Is(err, ErrScopedTokenMismatch):
			WriteLocalizedAppError(w, r, "MCPServer.ServeHTTP", "api.agent_harness.scoped_token.forbidden.app_error", http.StatusForbidden)
		default:
			s.logger().Error("Failed to verify scoped run token for MCP request", mlog.Err(err))
			WriteLocalizedAppError(w, r, "MCPServer.ServeHTTP", "api.agent_harness.internal.app_error", http.StatusInternalServerError)
		}
		return
	}

	if !verified.Claims.HasScope(ScopeMCPRead) && !verified.Claims.HasScope(ScopeMCPWrite) {
		WriteLocalizedAppError(w, r, "MCPServer.ServeHTTP", "api.agent_harness.scoped_token.forbidden.app_error", http.StatusForbidden)
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, mcpMaxRequestBytes)
	body, err := io.ReadAll(r.Body)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			WriteLocalizedAppError(w, r, "MCPServer.ServeHTTP", "api.agent_harness.mcp.body_too_large.app_error", http.StatusRequestEntityTooLarge)
			return
		}
		writeJSONRPCError(w, nil, jsonrpcCodeParseError, "failed to read request body")
		return
	}

	var req jsonrpcRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeJSONRPCError(w, nil, jsonrpcCodeParseError, "invalid JSON payload")
		return
	}

	if req.JSONRPC != "2.0" || strings.TrimSpace(req.Method) == "" {
		writeJSONRPCError(w, req.ID, jsonrpcCodeInvalidRequest, "invalid JSON-RPC 2.0 request")
		return
	}

	switch req.Method {
	case "notifications/initialized":
		w.WriteHeader(http.StatusAccepted)
		return

	case "initialize":
		protoVer := mcpDefaultProtocolVer
		if len(req.Params) > 0 {
			var p struct {
				ProtocolVersion string `json:"protocolVersion"`
			}
			if json.Unmarshal(req.Params, &p) == nil && p.ProtocolVersion == mcpCompatProtocolVer {
				protoVer = mcpCompatProtocolVer
			}
		}
		writeJSONRPCResult(w, req.ID, map[string]any{
			"protocolVersion": protoVer,
			"capabilities": map[string]any{
				"tools": map[string]any{},
			},
			"serverInfo": map[string]any{
				"name":    mcpServerName,
				"version": mcpServerVersion,
			},
		})
		return

	case "ping":
		writeJSONRPCResult(w, req.ID, map[string]any{})
		return

	case "tools/list":
		writeJSONRPCResult(w, req.ID, map[string]any{
			"tools": mcpToolDefinitions(),
		})
		return

	case "tools/call":
		s.handleToolsCall(w, rctx, verified, req)
		return

	default:
		if len(req.ID) == 0 {
			// Unknown JSON-RPC notification: accept silently per JSON-RPC 2.0 spec.
			w.WriteHeader(http.StatusAccepted)
			return
		}
		writeJSONRPCError(w, req.ID, jsonrpcCodeMethodNotFound, fmt.Sprintf("method not found: %s", req.Method))
	}
}

func mcpToolDefinitions() []mcpToolDefinition {
	return []mcpToolDefinition{
		{
			Name:        "bettermost_get_thread",
			Description: "Read messages from a Bettermost thread accessible to the run owner (defaults to the current agent thread).",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"root_post_id": map[string]any{
						"type":        "string",
						"description": "Optional root post ID of the thread to read. Defaults to the current thread.",
					},
					"limit": map[string]any{
						"type":        "integer",
						"description": "Maximum number of posts to return (1-100, default 50).",
						"minimum":     1,
						"maximum":     mcpMaxThreadPosts,
					},
				},
			},
		},
		{
			Name:        "bettermost_get_channel_messages",
			Description: "Read recent messages from a Bettermost channel that the run owner has permission to read.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"channel_id"},
				"properties": map[string]any{
					"channel_id": map[string]any{
						"type":        "string",
						"description": "ID of the channel to read messages from.",
					},
					"limit": map[string]any{
						"type":        "integer",
						"description": "Maximum number of messages to return (1-50, default 20).",
						"minimum":     1,
						"maximum":     mcpMaxChannelMessages,
					},
				},
			},
		},
		{
			Name:        "bettermost_search_posts",
			Description: "Search Bettermost posts strictly within channels accessible to the run owner.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"query"},
				"properties": map[string]any{
					"query": map[string]any{
						"type":        "string",
						"description": "Search query string.",
					},
					"team_id": map[string]any{
						"type":        "string",
						"description": "Optional team ID to restrict search scope.",
					},
					"limit": map[string]any{
						"type":        "integer",
						"description": "Maximum number of posts to return (1-25, default 10).",
						"minimum":     1,
						"maximum":     mcpMaxSearchPosts,
					},
				},
			},
		},
		{
			Name:        "bettermost_list_channels",
			Description: "List Bettermost channels visible to the run owner.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"team_id": map[string]any{
						"type":        "string",
						"description": "Optional team ID to filter channels.",
					},
					"limit": map[string]any{
						"type":        "integer",
						"description": "Maximum number of channels to return (1-100, default 50).",
						"minimum":     1,
						"maximum":     mcpMaxListChannels,
					},
				},
			},
		},
		{
			Name:        "bettermost_get_user",
			Description: "Look up safe public profile fields for a Bettermost user by user_id or username.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"user_id": map[string]any{
						"type":        "string",
						"description": "Bettermost user ID.",
					},
					"username": map[string]any{
						"type":        "string",
						"description": "Bettermost username.",
					},
				},
			},
		},
		{
			Name:        "bettermost_post_thread_reply",
			Description: "Post a reply as the agent bot strictly inside the current agent thread.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"message"},
				"properties": map[string]any{
					"message": map[string]any{
						"type":        "string",
						"description": "Markdown message text to post in the current thread.",
					},
					"file_ids": map[string]any{
						"type":        "array",
						"items":       map[string]any{"type": "string"},
						"description": "Optional IDs of files uploaded in this channel to attach to the reply.",
					},
				},
			},
		},
	}
}

func clampLimit(val, defVal, maxVal int) int {
	if val <= 0 {
		return defVal
	}
	if val > maxVal {
		return maxVal
	}
	return val
}

func (s *MCPServer) handleToolsCall(w http.ResponseWriter, rctx request.CTX, verified *VerifiedRunToken, req jsonrpcRequest) {
	var params struct {
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
	}
	if err := json.Unmarshal(req.Params, &params); err != nil || strings.TrimSpace(params.Name) == "" {
		writeJSONRPCError(w, req.ID, jsonrpcCodeInvalidParams, "tools/call requires name and optional arguments object")
		return
	}
	if len(params.Arguments) == 0 || string(params.Arguments) == "null" {
		params.Arguments = json.RawMessage(`{}`)
	}

	switch params.Name {
	case "bettermost_get_thread":
		if !verified.Claims.HasScope(ScopeMCPRead) {
			writeJSONRPCResult(w, req.ID, mcpToolErrorResult("forbidden: token lacks mcp:read scope"))
			return
		}
		var args struct {
			RootPostID string `json:"root_post_id"`
			Limit      int    `json:"limit"`
		}
		if err := json.Unmarshal(params.Arguments, &args); err != nil {
			writeJSONRPCError(w, req.ID, jsonrpcCodeInvalidParams, "invalid arguments for bettermost_get_thread")
			return
		}
		rootPostID := strings.TrimSpace(args.RootPostID)
		if rootPostID == "" {
			rootPostID = verified.Thread.RootPostId
		}
		limit := clampLimit(args.Limit, mcpDefaultThreadPosts, mcpMaxThreadPosts)
		posts, err := s.cfg.Host.GetThreadPostsForUser(rctx, verified.Claims.OwnerUserID, rootPostID, limit)
		if err != nil {
			writeJSONRPCResult(w, req.ID, mapMCPHostError(err))
			return
		}
		writeJSONRPCResult(w, req.ID, mcpToolTextResult(map[string]any{
			"root_post_id": rootPostID,
			"posts":        posts,
		}))

	case "bettermost_get_channel_messages":
		if !verified.Claims.HasScope(ScopeMCPRead) {
			writeJSONRPCResult(w, req.ID, mcpToolErrorResult("forbidden: token lacks mcp:read scope"))
			return
		}
		var args struct {
			ChannelID string `json:"channel_id"`
			Limit     int    `json:"limit"`
		}
		if err := json.Unmarshal(params.Arguments, &args); err != nil || strings.TrimSpace(args.ChannelID) == "" {
			writeJSONRPCError(w, req.ID, jsonrpcCodeInvalidParams, "bettermost_get_channel_messages requires channel_id")
			return
		}
		limit := clampLimit(args.Limit, mcpDefaultChannelMsgs, mcpMaxChannelMessages)
		posts, err := s.cfg.Host.GetChannelMessagesForUser(rctx, verified.Claims.OwnerUserID, strings.TrimSpace(args.ChannelID), limit)
		if err != nil {
			writeJSONRPCResult(w, req.ID, mapMCPHostError(err))
			return
		}
		writeJSONRPCResult(w, req.ID, mcpToolTextResult(map[string]any{
			"channel_id": strings.TrimSpace(args.ChannelID),
			"posts":      posts,
		}))

	case "bettermost_search_posts":
		if !verified.Claims.HasScope(ScopeMCPRead) {
			writeJSONRPCResult(w, req.ID, mcpToolErrorResult("forbidden: token lacks mcp:read scope"))
			return
		}
		var args struct {
			Query  string `json:"query"`
			TeamID string `json:"team_id"`
			Limit  int    `json:"limit"`
		}
		if err := json.Unmarshal(params.Arguments, &args); err != nil || strings.TrimSpace(args.Query) == "" {
			writeJSONRPCError(w, req.ID, jsonrpcCodeInvalidParams, "bettermost_search_posts requires non-empty query")
			return
		}
		limit := clampLimit(args.Limit, mcpDefaultSearchPosts, mcpMaxSearchPosts)
		posts, err := s.cfg.Host.SearchPostsForUser(rctx, verified.Claims.OwnerUserID, strings.TrimSpace(args.Query), strings.TrimSpace(args.TeamID), limit)
		if err != nil {
			writeJSONRPCResult(w, req.ID, mapMCPHostError(err))
			return
		}
		writeJSONRPCResult(w, req.ID, mcpToolTextResult(map[string]any{
			"posts": posts,
		}))

	case "bettermost_list_channels":
		if !verified.Claims.HasScope(ScopeMCPRead) {
			writeJSONRPCResult(w, req.ID, mcpToolErrorResult("forbidden: token lacks mcp:read scope"))
			return
		}
		var args struct {
			TeamID string `json:"team_id"`
			Limit  int    `json:"limit"`
		}
		if err := json.Unmarshal(params.Arguments, &args); err != nil {
			writeJSONRPCError(w, req.ID, jsonrpcCodeInvalidParams, "invalid arguments for bettermost_list_channels")
			return
		}
		limit := clampLimit(args.Limit, mcpDefaultListChannels, mcpMaxListChannels)
		channels, err := s.cfg.Host.ListChannelsForUser(rctx, verified.Claims.OwnerUserID, strings.TrimSpace(args.TeamID), limit)
		if err != nil {
			writeJSONRPCResult(w, req.ID, mapMCPHostError(err))
			return
		}
		writeJSONRPCResult(w, req.ID, mcpToolTextResult(map[string]any{
			"channels": channels,
		}))

	case "bettermost_get_user":
		if !verified.Claims.HasScope(ScopeMCPRead) {
			writeJSONRPCResult(w, req.ID, mcpToolErrorResult("forbidden: token lacks mcp:read scope"))
			return
		}
		var args struct {
			UserID   string `json:"user_id"`
			Username string `json:"username"`
		}
		if err := json.Unmarshal(params.Arguments, &args); err != nil {
			writeJSONRPCError(w, req.ID, jsonrpcCodeInvalidParams, "invalid arguments for bettermost_get_user")
			return
		}
		userID := strings.TrimSpace(args.UserID)
		username := strings.TrimSpace(args.Username)
		if userID == "" && username == "" {
			writeJSONRPCError(w, req.ID, jsonrpcCodeInvalidParams, "bettermost_get_user requires user_id or username")
			return
		}
		profile, err := s.cfg.Host.GetUserProfile(rctx, userID, username)
		if err != nil {
			writeJSONRPCResult(w, req.ID, mapMCPHostError(err))
			return
		}
		// Copy into a fresh safe struct defensively.
		safeProfile := MCPUserProfile{
			ID:        profile.ID,
			Username:  profile.Username,
			FirstName: profile.FirstName,
			LastName:  profile.LastName,
			Nickname:  profile.Nickname,
			Position:  profile.Position,
			IsBot:     profile.IsBot,
		}
		writeJSONRPCResult(w, req.ID, mcpToolTextResult(safeProfile))

	case "bettermost_post_thread_reply":
		if !verified.Claims.HasScope(ScopeMCPWrite) {
			writeJSONRPCResult(w, req.ID, mcpToolErrorResult("forbidden: token lacks mcp:write scope"))
			return
		}
		var args struct {
			Message    string   `json:"message"`
			FileIDs    []string `json:"file_ids"`
			ChannelID  string   `json:"channel_id"`
			RootPostID string   `json:"root_post_id"`
		}
		if err := json.Unmarshal(params.Arguments, &args); err != nil || strings.TrimSpace(args.Message) == "" {
			writeJSONRPCError(w, req.ID, jsonrpcCodeInvalidParams, "bettermost_post_thread_reply requires non-empty message")
			return
		}
		if args.ChannelID != "" && strings.TrimSpace(args.ChannelID) != verified.Claims.ChannelID {
			writeJSONRPCResult(w, req.ID, mcpToolErrorResult("forbidden: replies are restricted to the current agent thread channel"))
			return
		}
		if args.RootPostID != "" && strings.TrimSpace(args.RootPostID) != verified.Thread.RootPostId {
			writeJSONRPCResult(w, req.ID, mcpToolErrorResult("forbidden: replies are restricted to the current agent thread"))
			return
		}
		post, err := s.cfg.Host.PostThreadReply(
			rctx,
			verified.Thread.BotUserId,
			verified.Claims.ChannelID,
			verified.Thread.RootPostId,
			args.Message,
			args.FileIDs,
		)
		if err != nil {
			writeJSONRPCResult(w, req.ID, mapMCPHostError(err))
			return
		}
		writeJSONRPCResult(w, req.ID, mcpToolTextResult(post))

	default:
		writeJSONRPCError(w, req.ID, jsonrpcCodeInvalidParams, fmt.Sprintf("unknown tool: %s", params.Name))
	}
}

func mapMCPHostError(err error) mcpToolCallResult {
	switch {
	case errors.Is(err, ErrMCPForbidden):
		return mcpToolErrorResult("forbidden: owner user does not have permission for this resource")
	case errors.Is(err, ErrMCPNotFound):
		return mcpToolErrorResult("not found")
	default:
		return mcpToolErrorResult("tool execution failed")
	}
}
