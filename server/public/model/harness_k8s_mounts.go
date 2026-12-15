// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package model

import (
	"fmt"
	"path"
	"regexp"
	"strings"
)

const (
	HarnessK8sMountSourceConfigMap = "configMap"
	HarnessK8sMountSourcePVC       = "pvc"
)

// HarnessK8sConfigMapKeyToPath projects a single ConfigMap key to a relative path under MountPath.
type HarnessK8sConfigMapKeyToPath struct {
	Key  string `json:"Key"`
	Path string `json:"Path"`
}

// HarnessK8sReadOnlyMount describes a single read-only ConfigMap or PVC volume mounted
// into every Kubernetes runner pod.
type HarnessK8sReadOnlyMount struct {
	Name          string                         `json:"Name"`
	Source        string                         `json:"Source"`
	ConfigMapName string                         `json:"ConfigMapName,omitempty"`
	ClaimName     string                         `json:"ClaimName,omitempty"`
	MountPath     string                         `json:"MountPath"`
	SubPath       string                         `json:"SubPath,omitempty"`
	Optional      bool                           `json:"Optional,omitempty"`
	Items         []HarnessK8sConfigMapKeyToPath `json:"Items,omitempty"`
}

var (
	harnessK8sRFC1123LabelRegexp = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$`)
	harnessK8sConfigMapKeyRegexp = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
)

// harnessK8sReservedMountPaths lists paths that read-only extra mounts must never overlap
// (neither mount at/under them nor mount at a parent that would shadow them).
var harnessK8sReservedMountPaths = []string{
	"/workspace",
	"/opt/bettermost-runner",
	"/opt/harness-clis",
	"/var/run/secrets",
	"/proc",
	"/sys",
	"/dev",
	"/bin",
	"/sbin",
	"/usr",
	"/lib",
	"/lib64",
	"/home/runner",
	"/etc/ssl",
}

// harnessK8sForbiddenExtraPATHPrefixes lists directories that ExtraPATH must never reference.
var harnessK8sForbiddenExtraPATHPrefixes = []string{
	"/workspace",
	"/proc",
	"/sys",
	"/dev",
	"/var/run/secrets",
	"/tmp",
}

func isValidHarnessK8sRFC1123Label(name string) bool {
	return len(name) > 0 && len(name) <= 63 && harnessK8sRFC1123LabelRegexp.MatchString(name)
}

func isValidHarnessK8sRFC1123Subdomain(name string) bool {
	if len(name) == 0 || len(name) > 253 {
		return false
	}
	for _, label := range strings.Split(name, ".") {
		if !isValidHarnessK8sRFC1123Label(label) {
			return false
		}
	}
	return true
}

func hasControlOrDollar(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f || s[i] == '$' {
			return true
		}
	}
	return false
}

func hasDotDotSegment(p string) bool {
	for _, seg := range strings.Split(p, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

func isSameOrDescendantPath(candidate, base string) bool {
	return candidate == base || strings.HasPrefix(candidate, base+"/")
}

func pathsOverlap(a, b string) bool {
	return isSameOrDescendantPath(a, b) || isSameOrDescendantPath(b, a)
}

// ValidateHarnessK8sReadOnlyMounts validates and returns a normalized copy of mounts.
func ValidateHarnessK8sReadOnlyMounts(mounts []HarnessK8sReadOnlyMount) ([]HarnessK8sReadOnlyMount, error) {
	if len(mounts) == 0 {
		return nil, nil
	}

	seenNames := make(map[string]struct{}, len(mounts))
	seenMountPaths := make(map[string]struct{}, len(mounts))
	normalized := make([]HarnessK8sReadOnlyMount, 0, len(mounts))

	for i, raw := range mounts {
		name := strings.TrimSpace(raw.Name)
		if !isValidHarnessK8sRFC1123Label(name) {
			return nil, fmt.Errorf("extra read-only mount[%d]: invalid volume name %q (must be RFC 1123 DNS label)", i, raw.Name)
		}
		if name == "workspace" {
			return nil, fmt.Errorf("extra read-only mount[%d]: volume name %q is reserved", i, name)
		}
		if _, dup := seenNames[name]; dup {
			return nil, fmt.Errorf("extra read-only mount[%d]: duplicate volume name %q", i, name)
		}
		seenNames[name] = struct{}{}

		mountPath := strings.TrimSpace(raw.MountPath)
		if mountPath == "" || !strings.HasPrefix(mountPath, "/") || hasControlOrDollar(mountPath) || hasDotDotSegment(mountPath) {
			return nil, fmt.Errorf("extra read-only mount %q: invalid mountPath %q", name, raw.MountPath)
		}
		cleanedMountPath := path.Clean(mountPath)
		if cleanedMountPath != mountPath || cleanedMountPath == "/" {
			return nil, fmt.Errorf("extra read-only mount %q: mountPath %q must be a clean non-root absolute path", name, raw.MountPath)
		}
		if _, dup := seenMountPaths[cleanedMountPath]; dup {
			return nil, fmt.Errorf("extra read-only mount %q: duplicate mountPath %q", name, cleanedMountPath)
		}
		for _, reserved := range harnessK8sReservedMountPaths {
			if pathsOverlap(cleanedMountPath, reserved) {
				return nil, fmt.Errorf("extra read-only mount %q: mountPath %q overlaps reserved path %q", name, cleanedMountPath, reserved)
			}
		}
		seenMountPaths[cleanedMountPath] = struct{}{}

		subPath := strings.TrimSpace(raw.SubPath)
		if subPath != "" {
			if strings.HasPrefix(subPath, "/") || hasControlOrDollar(subPath) || hasDotDotSegment(subPath) {
				return nil, fmt.Errorf("extra read-only mount %q: invalid subPath %q", name, raw.SubPath)
			}
			cleanedSubPath := path.Clean(subPath)
			if cleanedSubPath != subPath || cleanedSubPath == "." {
				return nil, fmt.Errorf("extra read-only mount %q: subPath %q must be a clean relative path", name, raw.SubPath)
			}
		}

		source := strings.TrimSpace(raw.Source)
		cmName := strings.TrimSpace(raw.ConfigMapName)
		claimName := strings.TrimSpace(raw.ClaimName)

		out := HarnessK8sReadOnlyMount{
			Name:      name,
			Source:    source,
			MountPath: cleanedMountPath,
			SubPath:   subPath,
		}

		switch source {
		case HarnessK8sMountSourceConfigMap:
			if !isValidHarnessK8sRFC1123Subdomain(cmName) {
				return nil, fmt.Errorf("extra read-only mount %q: invalid configMapName %q", name, raw.ConfigMapName)
			}
			if claimName != "" {
				return nil, fmt.Errorf("extra read-only mount %q: claimName must be empty when source is %q", name, HarnessK8sMountSourceConfigMap)
			}
			out.ConfigMapName = cmName
			out.Optional = raw.Optional
			if len(raw.Items) > 0 {
				seenItemPaths := make(map[string]struct{}, len(raw.Items))
				items := make([]HarnessK8sConfigMapKeyToPath, 0, len(raw.Items))
				for j, item := range raw.Items {
					key := strings.TrimSpace(item.Key)
					if key == "" || len(key) > 253 || key == "." || key == ".." || !harnessK8sConfigMapKeyRegexp.MatchString(key) {
						return nil, fmt.Errorf("extra read-only mount %q: items[%d] has invalid ConfigMap key %q", name, j, item.Key)
					}
					itemPath := strings.TrimSpace(item.Path)
					if itemPath == "" || strings.HasPrefix(itemPath, "/") || hasControlOrDollar(itemPath) || hasDotDotSegment(itemPath) {
						return nil, fmt.Errorf("extra read-only mount %q: items[%d] has invalid path %q", name, j, item.Path)
					}
					cleanedItemPath := path.Clean(itemPath)
					if cleanedItemPath != itemPath || cleanedItemPath == "." {
						return nil, fmt.Errorf("extra read-only mount %q: items[%d] path %q must be a clean relative path", name, j, item.Path)
					}
					if _, dup := seenItemPaths[cleanedItemPath]; dup {
						return nil, fmt.Errorf("extra read-only mount %q: duplicate item path %q", name, cleanedItemPath)
					}
					seenItemPaths[cleanedItemPath] = struct{}{}
					items = append(items, HarnessK8sConfigMapKeyToPath{
						Key:  key,
						Path: cleanedItemPath,
					})
				}
				out.Items = items
			}
		case HarnessK8sMountSourcePVC:
			if !isValidHarnessK8sRFC1123Subdomain(claimName) {
				return nil, fmt.Errorf("extra read-only mount %q: invalid claimName %q", name, raw.ClaimName)
			}
			if cmName != "" {
				return nil, fmt.Errorf("extra read-only mount %q: configMapName must be empty when source is %q", name, HarnessK8sMountSourcePVC)
			}
			if raw.Optional {
				return nil, fmt.Errorf("extra read-only mount %q: optional is not supported for %q mounts", name, HarnessK8sMountSourcePVC)
			}
			if len(raw.Items) > 0 {
				return nil, fmt.Errorf("extra read-only mount %q: items is not supported for %q mounts", name, HarnessK8sMountSourcePVC)
			}
			out.ClaimName = claimName
		default:
			return nil, fmt.Errorf("extra read-only mount %q: unsupported source %q (expected %q or %q)", name, raw.Source, HarnessK8sMountSourceConfigMap, HarnessK8sMountSourcePVC)
		}

		normalized = append(normalized, out)
	}

	return normalized, nil
}

// ValidateHarnessK8sExtraPATH validates a colon-separated list of clean absolute read-only
// tool directories to append to PATH inside runner pods.
func ValidateHarnessK8sExtraPATH(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}

	parts := strings.Split(trimmed, ":")
	seen := make(map[string]struct{}, len(parts))
	out := make([]string, 0, len(parts))

	for _, seg := range parts {
		if seg == "" {
			return "", fmt.Errorf("extraPATH %q must not contain empty entries", raw)
		}
		if !strings.HasPrefix(seg, "/") || hasControlOrDollar(seg) || hasDotDotSegment(seg) {
			return "", fmt.Errorf("extraPATH entry %q must be a clean absolute path", seg)
		}
		for i := 0; i < len(seg); i++ {
			switch seg[i] {
			case ' ', '\t', '\'', '"', '`', ';', '&', '|':
				return "", fmt.Errorf("extraPATH entry %q contains disallowed characters", seg)
			}
		}
		cleaned := path.Clean(seg)
		if cleaned != seg || cleaned == "/" {
			return "", fmt.Errorf("extraPATH entry %q must be a clean non-root absolute path", seg)
		}
		for _, forbidden := range harnessK8sForbiddenExtraPATHPrefixes {
			if isSameOrDescendantPath(cleaned, forbidden) {
				return "", fmt.Errorf("extraPATH entry %q must not reference %q", cleaned, forbidden)
			}
		}
		if _, dup := seen[cleaned]; dup {
			continue
		}
		seen[cleaned] = struct{}{}
		out = append(out, cleaned)
	}

	return strings.Join(out, ":"), nil
}
