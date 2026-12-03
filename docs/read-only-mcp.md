# DomBase read-only MCP for Claude Code

The staging endpoint is `https://dombase-staging.mouldingbase-dombase.workers.dev/mcp`. Ask the DomBase operator for the staging key through the approved private channel. Use one key for this deployment. Keep it out of committed files, Asana comments and chat prompts.

1. Export `DOMBASE_MCP_KEY` from your local secret store. On macOS, for a key already stored under the service `DomBase MCP staging`, run:

   ```sh
   export DOMBASE_MCP_KEY="$(security find-generic-password -s 'DomBase MCP staging' -w)"
   ```

2. Register the server with Claude Code in your user settings. Keep the single quotes so Claude Code can expand the environment variable when it connects.

   ```sh
   claude mcp add-json --scope user dombase-staging \
     '{"type":"http","url":"https://dombase-staging.mouldingbase-dombase.workers.dev/mcp","headers":{"Authorization":"Bearer ${DOMBASE_MCP_KEY}"}}'
   ```

3. Start `claude` from the same terminal and run `/mcp` to check the connection. Ask **Who works tomorrow?** and **How many hours did each employee work in the current pay period?** Compare the first with the published staging schedule and the second with recorded worked hours in Timesheets for the saved pay period. Claude Code should follow `nextAfterId` until it is `null`. [Anthropic’s MCP setup guide](https://code.claude.com/docs/en/mcp)

Tomorrow uses the workplace timezone and includes a published overnight shift if it carries work into that day. `recordedWorkedSeconds` is the worked-time answer. `reviewedPaidWorkSeconds` reflects the saved paid-time policy and decisions. Paid leave is separate, and `needsReview` means incomplete work has been left out of the totals. All time totals are in seconds.

The server reads team, published schedules, original clock punches, timesheet hours, time off, and the hours and attendance reports. It exposes no writes, payments, wages, SSNs, employee documents or labor-cost amounts. The request log keeps an operation name and timestamp. To remove this client connection, run `claude mcp remove --scope user dombase-staging`.
