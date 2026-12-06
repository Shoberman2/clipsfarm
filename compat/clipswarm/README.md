# clipswarm is now clipsfarm

This project was renamed. The code, docs and new releases are at **[clipsfarm](https://www.npmjs.com/package/clipsfarm)** ([GitHub](https://github.com/Shoberman2/clipsfarm)).

```bash
npx -y clipsfarm setup
```

This package only forwards to `clipsfarm`, so an existing `npx -y clipswarm mcp` in an MCP config keeps working and gets the current version. The `CLIPSWARM_*` environment variables and `~/.clipswarm` data are still read. Switch to the new name when you next touch your config:

```bash
claude mcp add clipsfarm -- npx -y clipsfarm mcp --out ./clips
```
