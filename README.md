# pi-rex

Start and manage child pi sessions in [Rex](https://www.superlogical.com/rex) tabs and panes.

## Install

```sh
pi install git:git@github.com:sethlopez/pi-rex
```

## Tools

The tools exist only in an interactive pi session that runs inside a Rex pane. In `pi -p`, outside
Rex, and in subagents, the extension registers nothing.

| Tool | What it does |
|---|---|
| `start_pi_session` | Starts an interactive pi session. By default it opens in a background tab of this Rex session. With `placement: "pane"`, the first child pane opens to the right of this pane, the second below the first, and any more in a background tab. |
| `list_pi_child_sessions` | Lists the open children this session started: name, placement, Rex block, and intercom state. |
| `close_pi_session` | Closes a child and its pane or tab. It cannot close other sessions. |

Each child gets the parent's provider and model, so a first message does not run before an
extension provider registers.

## Intercom

[pi-intercom](https://www.npmjs.com/package/pi-intercom) is optional. When it is installed, a
child with a task is told to report back to the parent with intercom, and `start_pi_session` waits
up to a minute for the child to connect. Use intercom to message any pi session. pi-rex does not
carry messages.

## Limits

- Children are tracked in memory. A reload or restart forgets them.
- Moving a session between a pane and a tab is not built yet.

## Develop

```sh
npm install
npm run check
```
