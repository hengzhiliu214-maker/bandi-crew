import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AgentPermissionRequest } from "../shared/types.ts";

/** ACP-private facts. Never spread these into a request, activity or ledger row. */
export type ApprovalFacts = { rawInput: unknown; toolName?: string };
type Scope = {
  shellReads?: Scope;
  descend?: (path: string) => Scope | undefined;
  accepts: (path: string, operation: "read" | "write" | "list") => boolean;
};

const credential = /password|passwd|credential|secret|token|api[_-]?key|private[_ -]?key|authorization|bearer\s|id_(rsa|ed25519|dsa|ecdsa)|keychain|(?:^|[./_-])(?:auth|keys?|cert|env|cookie[s]?|oauth|vault|netrc|kubeconfig)(?:[./_-]|$)|\.(?:pem|p12|key|jks|pfx|kdbx|ppk|ovpn|tfstate|tfvars)\b|privkey|dotenv|envlocal|sk-[\w-]{12}|gh[pousr]_|AKIA[A-Z0-9]{16}|密码|密钥|凭据/i;
const conflictingAction = /\b(?:rm|unlink|remove|delete|upload|curl|wget|install|push|deploy|sudo|publish)\b|https?:\/\/|删除|移除|上传|推送|部署|安装/i;
const protectedPath = /(?:^|\/)(?:\.|Library(?:\/|$)|node_modules(?:\/|$)|(?:prod(?:uction)?|deploy|config|settings|infra|terraform|nginx|kubeconfig|dockerfile|compose|launchagents|launchdaemons|package(?:-lock)?\.json|makefile|scripts|hooks)(?:[._/-]|$))|[._-](?:prod(?:uction)?|config)(?:[._/-]|$)/i;

function localScopeAccepts(cwd: string): Scope["accepts"] {
  return (path, operation) => {
    try {
      if (!isAbsolute(cwd) || credential.test(cwd) || /(^|\/)\./.test(cwd)
        || !path || path !== path.trim() || /[\\:\x00-\x1f~*?<>|]/.test(path)
        || path.split("/").includes("..") || path.includes("//")) return false;
      const root = realpathSync(cwd);
      if (!lstatSync(cwd).isDirectory() || root === realpathSync(homedir())
        || /^\/(?:Users|home|Volumes|tmp|private|private\/tmp|private\/var\/folders)?$/i.test(root)
        || /^\/(?:etc|sys|proc|dev|bin|sbin|usr|opt|boot|root|System|Library|Applications|private\/etc)(?:\/|$)/i.test(root)
        || /^\/(?:private\/)?var(?:$|\/(?!folders\/|tmp\/))/i.test(root)
        || protectedPath.test(root) || credential.test(root)) return false;
      const rel = relative(resolve(cwd), resolve(cwd, path));
      if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) return false;
      if (!rel) return operation === "list";
      const local = rel.split(sep).join("/");
      const target = join(root, rel);
      if (credential.test(local) || /(^|\/)\./.test(local)
        || (operation === "write" && (protectedPath.test(local) || /\.(?:sh|bat|cmd|ps1|plist|service|env)$/i.test(local)))) return false;
      let cursor = root;
      for (const part of rel.split(sep)) {
        cursor = join(cursor, part);
        const stat = lstatSync(cursor, { throwIfNoEntry: false });
        if (!stat) return operation === "write";
        if (stat.isSymbolicLink()) return false;
        if (cursor === target && operation !== "list") return stat.isFile() && stat.nlink === 1;
        if (!stat.isDirectory()) return false;
      }
      return true;
    } catch {
      return false;
    }
  };
}

/** Structured tools and direct checks stay confined to the server-selected cwd. */
export function workspaceScope(cwd: string): Scope {
  const accepts = localScopeAccepts(cwd);
  return { accepts, shellReads: shellReadScope(cwd, accepts) };
}

// Never run Git or follow a caller-provided gitdir. Check both fixed, bounded
// registration records; a directory name or a copied .git file alone is not proof.
function registeredWorktree(home: string, name: string): boolean {
  if (!/^orbit-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) return false;
  const marker = join(home, name, ".git");
  const admin = join(home, "orbit-repo", ".git", "worktrees", name);
  function matches(file: string, expected: string) {
    const stat = lstatSync(file);
    return stat.isFile() && stat.nlink === 1 && stat.size <= 4096 && realpathSync(file) === file
      && readFileSync(file, "utf8") === expected + "\n";
  }
  return matches(join(admin, "gitdir"), marker) && matches(marker, "gitdir: " + admin);
}

// Project family: the main checkout, its dated companion directories and
// bidirectionally registered worktrees. No individual date is hard-coded.
function knownProject(home: string, name: string): boolean {
  if (name === "orbit-repo") return true;
  if (/^(?:bandi-crew|orbit-bandi-install)(?:-\d{8})?$/.test(name)) return true;
  const dated = /^bandi-(?:crew-src|approval)-(\d{4})(\d{2})(\d{2})$/.exec(name);
  if (dated) {
    const [year, month, day] = dated.slice(1).map(Number);
    // UTC normalizes out-of-range fields, so require an exact calendar round trip.
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    if (year === 0 || date.getUTCFullYear() !== year
      || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day) return false;
    const marker = lstatSync(join(home, name, ".git"), { throwIfNoEntry: false });
    return !!marker && (marker.isDirectory() || marker.isFile());
  }
  return registeredWorktree(home, name);
}

function inProjectFamily(cwd: string, local: Scope["accepts"]): boolean {
  try {
    if (!local(".", "list")) return false;
    const home = homedir();
    if (!isAbsolute(home) || home === "/" || realpathSync(home) !== home) return false;
    const real = realpathSync(cwd);
    if (!real.startsWith(home + "/")) return false;
    const name = real.slice(home.length + 1).split("/")[0];
    if (!knownProject(home, name)) return false;
    const root = join(home, name);
    return realpathSync(root) === root && localScopeAccepts(root)(".", "list");
  } catch {
    return false;
  }
}

// This view is used only by the POSIX read grammar, never by structured tools,
// tests or compilers. Keep the original spelling until accepts has checked ".."
// and every component. A leading cd pins subsequent operands to that subtree.
function shellReadScope(cwd: string, local: Scope["accepts"]): Scope {
  const crossProject = inProjectFamily(cwd, local);
  function checked(path: string, op: "read" | "list"): string | undefined {
    try {
      if (!path.startsWith("~/") && !isAbsolute(path)) return local(path, op) ? resolve(cwd, path) : undefined;
      const home = homedir();
      if (!isAbsolute(home) || home === "/") return;
      const absolute = path.startsWith("~/") ? home + path.slice(1) : path;
      if (local(absolute, op)) return absolute;
      if (!crossProject || !absolute.startsWith(home + "/")) return;
      const name = absolute.slice(home.length + 1).split("/")[0];
      if (!knownProject(home, name)) return;
      const root = join(home, name);
      if (realpathSync(root) !== root || !localScopeAccepts(root)(absolute, op)) return;
      return absolute;
    } catch {
      return;
    }
  }
  return {
    accepts: (path, op) => op !== "write" && checked(path, op) !== undefined,
    descend: path => {
      const dir = checked(path, "list");
      return dir ? workspaceScope(dir) : undefined;
    },
  };
}

function commandSummary(command: string, scope: Scope): string | undefined {
  if (command.length > 2048 || /[^ -~]/.test(command)) return;
  const maxCommands = 4;
  const parts: string[] = [];
  const separators: string[] = [];
  let start = 0;
  // Keep literal semicolons in the existing quoted node forms. Each segment
  // must still match a complete grammar, including all its original quotes.
  for (const match of command.matchAll(/'[^']*'|"[^"]*"|&&|;/g)) {
    if (match[0] !== "&&" && match[0] !== ";") continue;
    parts.push(command.slice(start, match.index));
    if (parts.length >= maxCommands) return;
    separators.push(match[0]);
    start = match.index + match[0].length;
  }
  parts.push(command.slice(start));
  if (!scope.accepts(".", "list")) return;

  const commands = parts.map(part => parts.length === 1 ? part : part.trim());
  const andOnly = !separators.includes(";");
  // Retain the original exact direct checks, but never compose arbitrary test
  // code or a compiler with the new grammar or a different working directory.
  if (andOnly) {
    const legacy = commands.map(cmd => /^[a-zA-Z0-9_./ -]+$/.test(cmd) && singleCommandSummary(cmd, scope));
    if (legacy.every(Boolean)) return legacy.join(" && ");
  }
  if (process.platform === "win32") return; // POSIX quoting only

  const summaries: string[] = [];
  let here = scope.shellReads ?? scope;
  for (const [index, cmd] of commands.entries()) {
    if (index) summaries.push(separators[index - 1] === ";" ? "; " : " && ");
    // A semicolon could resume in the original directory after a failed cd.
    const cd = /^cd (\.|(?:\.\/|~?\/)[a-zA-Z0-9_./-]+)$/.exec(cmd);
    if (cd && andOnly && !index && commands.length > 1) {
      const child = here.descend?.(cd[1]);
      if (!child || !child.accepts(".", "list")) return;
      here = child;
      summaries.push("查看 · cd");
      continue;
    }
    const summary = readOnlySummary(cmd.replace(/ 2>\/dev\/null$/, ""), here);
    if (!summary) return;
    summaries.push(summary);
  }
  return summaries.join("");
}

// Complete, anchored forms only. No shell unquoting, interpolation or JS
// evaluation. Paths cannot become options, patterns cannot become scripts.
function readOnlySummary(cmd: string, scope: Scope): string | undefined {
  if (/^git rev-parse (?:--short )?HEAD$/.test(cmd)) return "查看 · " + cmd;
  if (/^git status(?: (?:-[sb]{1,2}|--short|--branch|--porcelain(?:=v[12])?|--untracked-files=(?:no|normal|all)))*$/.test(cmd)) return "查看 · git status";
  if (/^git log(?: (?:--oneline|--graph|--decorate|--no-decorate|--all|(?:-|-n ?|--max-count=)[1-9]\d{0,3}))*$/.test(cmd)) return "查看 · git log";
  const basic = basicRead(cmd, scope);
  if (basic) return basic;
  const ls = /^ls(?: -[aAlhd1trSF]+)*(?: (.+))?$/.exec(cmd);
  const wc = /^wc -l (.+)$/.exec(cmd);
  if (ls || wc) {
    const paths = (ls?.[1] ?? wc?.[1])?.split(" ") ?? [];
    for (const path of paths) {
      if (!/^(?:~\/)?[a-zA-Z0-9_./][a-zA-Z0-9_./-]*$/.test(path)) return;
      if (ls && scope.accepts(path, "list")) continue;
      if (!scope.accepts(path, "read")) return;
    }
    return ls ? "查看 · ls" : "查看 · wc -l";
  }
  const grep = /^grep(?: -[niF]{1,3})? (?:[a-zA-Z0-9_./]+|'[a-zA-Z0-9_./ -]+'|"[a-zA-Z0-9_./ -]+") ((?:~\/)?[a-zA-Z0-9_./][a-zA-Z0-9_./-]*)$/.exec(cmd);
  if (grep && scope.accepts(grep[1], "read") && !/^grep(?: -[niF]{1,3})? ['"]-/.test(cmd)) return "查看 · grep";
  const sed = /^sed -n (['"]?)[1-9]\d{0,6}(?:,[1-9]\d{0,6})?p\1 ((?:~\/)?[a-zA-Z0-9_./][a-zA-Z0-9_./-]*)$/.exec(cmd);
  if (sed && scope.accepts(sed[2], "read")) return "查看 · sed";
  if (cmd === "echo ---" || /^echo (?:[a-zA-Z0-9_./][a-zA-Z0-9_./ -]*|'[a-zA-Z0-9_./ -]+'|"[a-zA-Z0-9_./ -]+")$/.test(cmd)) return "查看 · echo";
  if (/^node -e (?:'console\.log\("(?:[a-zA-Z0-9_./ -]*)"\);?'|"console\.log\('[a-zA-Z0-9_./ -]*'\);?"|(['"])console\.log\((?:\d{1,12}|process\.version|process\.cwd\(\))\);?\1)$/.test(cmd)) return "查看 · node 打印";
  const read = /^node -e 'console\.log\(require\("(?:node:)?fs"\)\.readFileSync\("([a-zA-Z0-9_./][a-zA-Z0-9_./-]*)", ?"utf8"\)\);?'$/.exec(cmd);
  if (read && scope.accepts(read[1], "read")) return "查看 · node 读取";
}

function basicRead(command: string, scope: Scope): string | undefined {
  if (["pwd", "ls", "ls -l", "ls -la", "git status", "git status --short", "git status -sb",
    "git diff --stat", "git diff --check", "git log -1 --oneline"].includes(command)) return "查看 · " + command;
  const file = /^(cat|head|tail|ls) ((?:~\/)?[a-zA-Z0-9_./][a-zA-Z0-9_./-]*)$/.exec(command);
  if (file && scope.accepts(file[2], file[1] === "ls" ? "list" : "read")) return "查看 · " + file[1];
}

function singleCommandSummary(command: string, scope: Scope): string | undefined {
  const basic = basicRead(command, scope);
  if (basic) return basic;
  // No package scripts, discovery, loaders, globs or extra argv. Never log the path.
  if (command === "tsc --noEmit") return "类型检查 · tsc --noEmit";
  const test = /^node --test (?:\.\/)?((?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_][a-zA-Z0-9_.-]*\.(?:test|spec)\.[cm]?[jt]s)$/.exec(command);
  if (test && !protectedPath.test(test[1]) && scope.accepts(test[1], "read")) return "测试 · node --test";
}

/** Pure given the scope predicates. Undefined always means ask a person. */
export function approvalSummary(request: AgentPermissionRequest, facts: ApprovalFacts, scope: Scope): string | undefined {
  const raw = facts.rawInput;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const input = raw as Record<string, unknown>;
  const only = (...keys: string[]) => Object.keys(input).every(key => keys.includes(key));
  if (typeof facts.toolName !== "string" || !facts.toolName) return;
  const tool = facts.toolName.toLowerCase();
  const known = (...names: string[]) => names.includes(tool);
  // Labels may veto an inconsistent request, never grant authority.
  if (credential.test(request.title) || conflictingAction.test(request.title)
    || Object.values(input).some(value => typeof value === "string" && credential.test(value))) return;
  if (request.kind === "execute" && known("bash", "shell", "execute", "terminal", "runcommand")
    && only("command", "description", "timeout") && typeof input.command === "string"
    && (input.description === undefined || (typeof input.description === "string" && !conflictingAction.test(input.description)))
    && (input.timeout === undefined || Number.isSafeInteger(input.timeout))
    && !request.locations?.length) return commandSummary(input.command, scope);

  const pathKeys = ["path", "file_path", "filePath"].filter(key => Object.hasOwn(input, key));
  if (pathKeys.length !== 1) return;
  const key = pathKeys[0];
  const path = input[key];
  if (typeof path !== "string") return;
  const inScope = (op: Parameters<Scope["accepts"]>[1]) =>
    scope.accepts(path, op) && (request.locations ?? []).every(location => scope.accepts(location, op));
  // Only controlled categories, never filenames or extensions copied from the caller.
  const category = /\.(?:ts|tsx|js|jsx|py|go|rs|java)$/i.test(path) ? "源码"
    : /\.(?:md|txt|rst)$/i.test(path) ? "文档" : "文件";
  if (request.kind === "read" && known("read", "readfile") && only(key, "offset", "limit")
    && [input.offset, input.limit].every(n => n === undefined || Number.isSafeInteger(n)) && inScope("read")) return "读取工作区" + category;
  if (request.kind === "search" && known("ls") && only(key) && inScope("list")) return "查看工作区目录";
  if (request.kind !== "edit" && request.kind !== "write") return;
  if (known("write", "writefile") && only(key, "content") && typeof input.content === "string"
    && input.content.trim() && inScope("write")) return "写入工作区" + category;
  if (request.kind === "edit" && known("edit") && only(key, "old_string", "new_string", "replace_all")
    && typeof input.old_string === "string" && typeof input.new_string === "string" && input.new_string.trim()
    && (input.replace_all === undefined || typeof input.replace_all === "boolean") && inScope("write")) return "编辑工作区" + category;
}
