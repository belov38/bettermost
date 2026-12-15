// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package model

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestValidateHarnessK8sReadOnlyMounts(t *testing.T) {
	t.Run("valid configMap with items and pvc mounts", func(t *testing.T) {
		mounts := []HarnessK8sReadOnlyMount{
			{
				Name:          "shared-skills",
				Source:        HarnessK8sMountSourceConfigMap,
				ConfigMapName: "bettermost-shared-skills",
				MountPath:     "/etc/codex/skills/company-tools",
				Optional:      true,
				Items: []HarnessK8sConfigMapKeyToPath{
					{Key: "skill.md", Path: "SKILL.md"},
					{Key: "guide.md", Path: "docs/guide.md"},
				},
			},
			{
				Name:          "codex-config",
				Source:        HarnessK8sMountSourceConfigMap,
				ConfigMapName: "bettermost-codex-config",
				MountPath:     "/etc/codex/config.toml",
				SubPath:       "config.toml",
			},
			{
				Name:      "shared-tools",
				Source:    HarnessK8sMountSourcePVC,
				ClaimName: "bettermost-shared-tools",
				MountPath: "/opt/shared",
				SubPath:   "v1",
			},
		}

		got, err := ValidateHarnessK8sReadOnlyMounts(mounts)
		require.NoError(t, err)
		require.Len(t, got, 3)
		assert.Equal(t, "shared-skills", got[0].Name)
		assert.True(t, got[0].Optional)
		assert.Len(t, got[0].Items, 2)
		assert.Equal(t, "v1", got[2].SubPath)
	})

	cases := []struct {
		name   string
		mounts []HarnessK8sReadOnlyMount
	}{
		{
			name: "reserved workspace volume name",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "workspace", Source: "configMap", ConfigMapName: "cm", MountPath: "/opt/shared"},
			},
		},
		{
			name: "invalid volume name uppercase",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "SharedTools", Source: "configMap", ConfigMapName: "cm", MountPath: "/opt/shared"},
			},
		},
		{
			name: "duplicate volume names",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "shared", Source: "configMap", ConfigMapName: "cm1", MountPath: "/opt/a"},
				{Name: "shared", Source: "configMap", ConfigMapName: "cm2", MountPath: "/opt/b"},
			},
		},
		{
			name: "duplicate mount paths",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "configMap", ConfigMapName: "cm1", MountPath: "/opt/shared"},
				{Name: "b", Source: "configMap", ConfigMapName: "cm2", MountPath: "/opt/shared"},
			},
		},
		{
			name: "mountPath root",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "configMap", ConfigMapName: "cm1", MountPath: "/"},
			},
		},
		{
			name: "mountPath relative",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "configMap", ConfigMapName: "cm1", MountPath: "opt/shared"},
			},
		},
		{
			name: "mountPath traversal",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "configMap", ConfigMapName: "cm1", MountPath: "/opt/../etc/codex"},
			},
		},
		{
			name: "mountPath overlaps /workspace",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "configMap", ConfigMapName: "cm1", MountPath: "/workspace/skills"},
			},
		},
		{
			name: "mountPath shadows /opt/bettermost-runner via /opt",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "configMap", ConfigMapName: "cm1", MountPath: "/opt"},
			},
		},
		{
			name: "mountPath overlaps /opt/harness-clis",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "configMap", ConfigMapName: "cm1", MountPath: "/opt/harness-clis/extra"},
			},
		},
		{
			name: "mountPath shadows /etc wholesale",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "configMap", ConfigMapName: "cm1", MountPath: "/etc"},
			},
		},
		{
			name: "mountPath overlaps /etc/ssl",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "configMap", ConfigMapName: "cm1", MountPath: "/etc/ssl/certs"},
			},
		},
		{
			name: "mountPath overlaps /usr",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "configMap", ConfigMapName: "cm1", MountPath: "/usr/local/bin"},
			},
		},
		{
			name: "mountPath overlaps /var/run/secrets",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "configMap", ConfigMapName: "cm1", MountPath: "/var/run/secrets/foo"},
			},
		},
		{
			name: "mountPath overlaps /home/runner",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "configMap", ConfigMapName: "cm1", MountPath: "/home/runner/.ssh"},
			},
		},
		{
			name: "subPath absolute",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "configMap", ConfigMapName: "cm1", MountPath: "/opt/shared", SubPath: "/file"},
			},
		},
		{
			name: "subPath traversal",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "configMap", ConfigMapName: "cm1", MountPath: "/opt/shared", SubPath: "../escape"},
			},
		},
		{
			name: "unsupported source",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "hostPath", MountPath: "/opt/shared"},
			},
		},
		{
			name: "configMap with claimName set",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "configMap", ConfigMapName: "cm1", ClaimName: "pvc1", MountPath: "/opt/shared"},
			},
		},
		{
			name: "pvc with optional true",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "pvc", ClaimName: "pvc1", MountPath: "/opt/shared", Optional: true},
			},
		},
		{
			name: "pvc with items",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "pvc", ClaimName: "pvc1", MountPath: "/opt/shared", Items: []HarnessK8sConfigMapKeyToPath{{Key: "a", Path: "a"}}},
			},
		},
		{
			name: "configMap item with traversal path",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "configMap", ConfigMapName: "cm1", MountPath: "/opt/shared", Items: []HarnessK8sConfigMapKeyToPath{{Key: "k", Path: "../escape"}}},
			},
		},
		{
			name: "configMap item with invalid key",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "configMap", ConfigMapName: "cm1", MountPath: "/opt/shared", Items: []HarnessK8sConfigMapKeyToPath{{Key: "dir/file", Path: "file"}}},
			},
		},
		{
			name: "configMap duplicate item path",
			mounts: []HarnessK8sReadOnlyMount{
				{Name: "a", Source: "configMap", ConfigMapName: "cm1", MountPath: "/opt/shared", Items: []HarnessK8sConfigMapKeyToPath{
					{Key: "k1", Path: "same.md"},
					{Key: "k2", Path: "same.md"},
				}},
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ValidateHarnessK8sReadOnlyMounts(tc.mounts)
			require.Error(t, err)
		})
	}
}

func TestValidateHarnessK8sExtraPATH(t *testing.T) {
	got, err := ValidateHarnessK8sExtraPATH("/opt/shared/bin:/opt/tools/bin:/opt/shared/bin")
	require.NoError(t, err)
	assert.Equal(t, "/opt/shared/bin:/opt/tools/bin", got)

	empty, err := ValidateHarnessK8sExtraPATH("   ")
	require.NoError(t, err)
	assert.Equal(t, "", empty)

	bad := []string{
		":/opt/shared/bin",
		"/opt/shared/bin:",
		"/opt/shared/bin::/opt/other/bin",
		"opt/shared/bin",
		"/",
		"/opt/shared/../bin",
		"/opt/shared/bin/",
		"/workspace/bin",
		"/workspace",
		"/tmp/bin",
		"/opt/shared/$HOME",
		"/opt/shared/bin;rm -rf /",
		"/opt/shared with spaces",
	}
	for _, raw := range bad {
		t.Run(raw, func(t *testing.T) {
			_, err := ValidateHarnessK8sExtraPATH(raw)
			require.Error(t, err)
		})
	}
}
