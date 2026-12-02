//go:build !release

package payload

func Embedded() Input {
	return Input{Metadata: []byte(`{"schemaVersion":1,"product":"dev-mix","version":"0.2.0","nodeVersion":"24.22.0","dshVersion":"0.2.2-rc.5","tuiVersion":"0.20.2","reviewerVersion":"0.1.0","reviewerPackage":"@devneya/dsh-reviewer","buildId":"development","fullIdentity":"","target":"development","files":{}}`)}
}
