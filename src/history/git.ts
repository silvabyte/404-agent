/** How git is run on 404-agent's own repos, whatever the person's settings are. */

/**
 * No programs of theirs, and files byte for byte: Git for Windows turns line ends into CRLF unless told not to, and undo
 * would write that to the unit.
 */
export const GIT = ["git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false", "-c", "core.longpaths=true"];
