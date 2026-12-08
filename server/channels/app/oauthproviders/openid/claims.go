// Copyright (c) 2026-present Bettermost contributors.
// See LICENSE.txt for license information.

package oauthopenid

import (
	"encoding/json"
	"strconv"
	"strings"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
)

// tokenClaimsProp is the Props key under which the user built from an ID
// token carries the token's verified claims to GetUserFromJSON. That user is
// never stored.
const tokenClaimsProp = "oidc_id_token_claims"

func claimString(claims map[string]any, name string) string {
	switch v := claims[name].(type) {
	case string:
		return strings.TrimSpace(v)
	case json.Number:
		return v.String()
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64)
	}
	return ""
}

// entraIssuerPrefixes are the issuers of Microsoft Entra ID's v2.0 and v1.0
// endpoints.
var entraIssuerPrefixes = []string{"https://login.microsoftonline.com/", "https://sts.windows.net/"}

func isEntraIssuer(iss string) bool {
	for _, prefix := range entraIssuerPrefixes {
		if strings.HasPrefix(iss, prefix) {
			return true
		}
	}
	return false
}

// subjectOf returns the stable identifier of the user, read from verified ID
// token claims. Microsoft Entra ID's sub is pairwise per application, so its
// object ID is used instead, as the legacy Office 365 sign-in did; every other
// provider is keyed by sub.
//
// Identifiers are compared exactly, untrimmed: sub is case and whitespace
// sensitive. An empty result means the claims identify no one: every ID token
// must carry a sub, even when the object ID is used.
func subjectOf(tokenClaims map[string]any) string {
	sub, _ := tokenClaims["sub"].(string)
	if sub == "" {
		return ""
	}
	if iss, _ := tokenClaims["iss"].(string); isEntraIssuer(iss) {
		if oid, _ := tokenClaims["oid"].(string); oid != "" {
			return oid
		}
	}
	return sub
}

// userFromClaims builds the user the claims describe, identified by subject.
// settings may be nil.
func userFromClaims(claims map[string]any, subject string, settings *model.SSOSettings) *model.User {
	user := &model.User{}

	authData := subject
	user.AuthData = &authData
	user.Email = strings.ToLower(claimString(claims, "email"))

	var username string
	preferred := claimString(claims, "preferred_username")
	if settings != nil && model.SafeDereference(settings.UsePreferredUsername) && preferred != "" {
		// Like the other providers, keep only the part before an @.
		username = strings.Split(preferred, "@")[0]
	} else if user.Email != "" {
		username = strings.Split(user.Email, "@")[0]
	} else if preferred != "" {
		username = strings.Split(preferred, "@")[0]
	} else {
		username = claimString(claims, "nickname")
	}
	user.Username = model.CleanUsername(mlog.CreateConsoleLogger(), username)

	user.FirstName = claimString(claims, "given_name")
	user.LastName = claimString(claims, "family_name")
	if user.FirstName == "" && user.LastName == "" {
		name := strings.Fields(claimString(claims, "name"))
		if len(name) > 0 {
			user.FirstName = name[0]
			user.LastName = strings.Join(name[1:], " ")
		}
	}

	return user
}

// tokenClaims returns the verified ID token claims tokenUser carries.
func tokenClaims(tokenUser *model.User) map[string]any {
	if tokenUser == nil || tokenUser.Props[tokenClaimsProp] == "" {
		return nil
	}
	var claims map[string]any
	if err := json.Unmarshal([]byte(tokenUser.Props[tokenClaimsProp]), &claims); err != nil {
		return nil
	}
	return claims
}

// lookupClaim resolves a claim path: a claim name, or a dot-separated path
// into nested objects ("realm_access.roles"). A claim whose name itself
// contains dots, such as a URI-named claim, is matched first.
func lookupClaim(claims map[string]any, path string) any {
	if v, ok := claims[path]; ok {
		return v
	}
	var current any = claims
	for part := range strings.SplitSeq(path, ".") {
		obj, ok := current.(map[string]any)
		if !ok {
			return nil
		}
		if current, ok = obj[part]; !ok {
			return nil
		}
	}
	return current
}

// claimValues flattens a claim value into strings: a scalar into one value,
// an array into one value per scalar element. Objects and nulls yield none.
func claimValues(v any) []string {
	scalar := func(v any) (string, bool) {
		switch t := v.(type) {
		case string:
			return t, t != ""
		case bool:
			return strconv.FormatBool(t), true
		case float64:
			return strconv.FormatFloat(t, 'f', -1, 64), true
		case json.Number:
			return t.String(), true
		}
		return "", false
	}

	if arr, ok := v.([]any); ok {
		out := make([]string, 0, len(arr))
		for _, e := range arr {
			if s, ok := scalar(e); ok {
				out = append(out, s)
			}
		}
		return out
	}
	if s, ok := scalar(v); ok {
		return []string{s}
	}
	return nil
}
