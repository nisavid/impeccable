# Qualify the repack procedure and verify each upstream refresh

The fork trusts the selected upstream stable-release stream for the copied skill and runtime content. An unchanged, reviewed repacker may publish a new verified upstream payload after deterministic provenance, fidelity, archive, and compatibility checks, without another downstream agent review of that copied payload. This is a narrow exception to repeated upstream-payload review; fork-owned code and configuration still require independent review. On the Claude route, that copied content is the Claude copy from the signed archive, passed through the fork's reviewed rewrite of script paths.

The engine is upstream's and falls under the same trust. Each build checks that the engine version and checksums in the signed archive are well formed, name one version, and include every required platform. The fork does not review the engine's behavior, and a new engine version alone does not stop promotion. Launchers, hooks, agents, page scripts, other executables, and literal origins remain enrolled and reviewed.

A changed packaging procedure, signing identity, license, unsupported package shape, or detected expansion of runtime capabilities stops promotion for investigation and renewed qualification. Input-integrity failures and failed checks retain the last qualified publication. The accepted scope is a vanilla repack, not authority to make semantic upstream changes.

The first repack requires actual observations on the requested ChatGPT, Codex Cloud, and local Codex routes, including the requested account delivery and automatic synchronization. Upload acceptance, documentation, and a successful manual upgrade are distinct evidence. An unavailable route or reduced capability returns a concrete decision before the claimed scope is narrowed or the working official installation is removed.

The [acceptance plan](../repack-acceptance-plan.md) defines the initial observations, routine checks, promotion order, and recovery cases. This [qualification decision](https://github.com/nisavid/impeccable/issues/6) defines the requirements; implementation and successful execution remain separate work.
