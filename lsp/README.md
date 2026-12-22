# DSE SDP LSP

The VS Code DSE SDP LSP extension provides support for creating simulation config files.

The extension highlights `uses` names and their references in `var`, `file`, `workflow` and `model` statements. Hover over a reference to see its source. Unresolved names appear in the editor's error color.

Lua models use the exact alias declared in `uses`. Other models match the names exported by a Taskfile's `metadata.models`. If metadata is unavailable, the extension accepts the alias or a dotted child (for example, `dse.fmi.mcl` under `dse.fmi`).

Workflow names are highlighted and checked against the selected Taskfile's `tasks`. `workflow build uses tools` checks `tools`; `workflow build` checks the current model's source. The check is skipped when the task list is unavailable.

Ctrl+click (Go to Definition) a reference to jump to its `uses` declaration, or a workflow name to open the providing Taskfile read-only at that task.

The `var` names of a workflow are highlighted separately. Hover over one to see its `required` and `hint` (the Taskfile's `metadata.vars` entry for that task), or a note that no metadata is available. Ctrl+click opens the Taskfile read-only at that metadata entry. Without metadata it opens the var in the task's own `vars`. A var listed in neither is reported in the editor's error color, and Ctrl+click opens the task itself. A var that a task only uses in its commands or `requires` is not listed, so it is reported too. The check is skipped when the Taskfile or its task is unavailable. The Taskfile's `metadata` and `vars` are expected in block-style YAML, so a var declared only in flow style (`vars: {A: 1}`) is reported as well.
