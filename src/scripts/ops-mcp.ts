import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createOperationsServer } from "../mcp/operations-server";
import { readLocalDiagnosis } from "./ops-doctor";

// Local operators opt in by running this process under their own OS account.
// Never print anything other than protocol frames on stdout.
serveStdio(() => createOperationsServer(readLocalDiagnosis));
