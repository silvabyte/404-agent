/** How this computer's side tells the server that a run is a test, so it isn't counted as somebody using 404-agent. */
import { TEST_HEADER } from "../server/protocol";

/** Set SP404_AGENT_TEST=1 for anything automated: tests, checks, research scripts. What it starts inherits it. */
export const testRun = (): boolean => !["", "0", undefined].includes(process.env.SP404_AGENT_TEST);

/** The headers to add to a request to the server. */
export const marks = (test = testRun()): Record<string, string> => (test ? { [TEST_HEADER]: "1" } : {});
