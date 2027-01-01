//! Keeps macro values out of text that another program runs as code.

use super::*;

/// Stands for a placeholder in a scanned word.
const VALUE: char = '\u{1}';
/// Stands for a shell variable the outer shell expands.
const REF: char = '\u{2}';
const REF_END: char = '\u{3}';

#[derive(Default, Clone)]
struct Word {
    text: String,
    /// Holds a value, directly or through a variable.
    tainted: bool,
}

impl Word {
    fn is(&self) -> &str {
        &self.text
    }
    fn flag(&self) -> bool {
        self.text.starts_with('-') && self.text.len() > 1
    }
    fn short(&self) -> bool {
        self.flag() && !self.text.starts_with("--")
    }
    fn has(&self, c: char) -> bool {
        self.short() && self.text.contains(c)
    }
}

#[derive(Default)]
struct Cmd {
    words: Vec<Word>,
    /// Reads the output of the command before it.
    piped: bool,
    /// Values that reach it through a redirect or a substitution.
    fed: bool,
}

#[derive(Default)]
struct Frame {
    cmd: Cmd,
    word: Option<Word>,
    quote: Option<char>,
    redirect: bool,
    parens: u32,
    /// Whether anything in this substitution held a value.
    held: bool,
}

struct Scan {
    cmds: Vec<Cmd>,
    stack: Vec<Frame>,
}

impl Scan {
    fn top(&mut self) -> &mut Frame {
        self.stack.last_mut().unwrap()
    }
    fn push(&mut self, c: char) {
        self.top().word.get_or_insert_with(Word::default).text.push(c);
    }
    fn end_word(&mut self) {
        let f = self.top();
        if let Some(w) = f.word.take() {
            if std::mem::take(&mut f.redirect) {
                f.cmd.fed |= w.tainted;
            } else {
                f.cmd.words.push(w);
            }
        }
    }
    fn end_cmd(&mut self, pipe: bool) {
        self.end_word();
        let next = Cmd { piped: pipe, ..Cmd::default() };
        let done = std::mem::replace(&mut self.top().cmd, next);
        if done.words.is_empty() && !done.fed {
            // A pipe may continue on the next line.
            self.top().cmd.piped |= done.piped;
            return;
        }
        self.top().held |= done.fed || done.words.iter().any(|w| w.tainted);
        self.cmds.push(done);
    }
}

fn ident(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn scan(text: &str, known: &dyn Fn(&str) -> bool) -> Vec<Cmd> {
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let mut s = Scan { cmds: Vec::new(), stack: vec![Frame::default()] };
    let mut i = 0;
    while i < chars.len() {
        let (at, c) = chars[i];
        let next = chars.get(i + 1).map_or('\0', |x| x.1);
        let quote = s.top().quote;
        i += 1;
        if c == '{' {
            if let Some(name) = placeholder(text, at).filter(|n| known(n)) {
                s.push(VALUE);
                s.top().word.as_mut().unwrap().tainted = true;
                i += name.len() + 1;
                continue;
            }
        }
        if quote == Some('\'') {
            if c == '\'' {
                s.top().quote = None;
            } else {
                s.push(c);
            }
            continue;
        }
        match c {
            '\\' => {
                if next != '\n' && next != '\0' {
                    s.push(next);
                }
                i += 1;
            }
            '$' if next == '(' => {
                i += 1;
                s.top().word.get_or_insert_with(Word::default);
                s.stack.push(Frame::default());
            }
            '<' | '>' if next == '(' && quote.is_none() => {
                i += 1;
                s.top().word.get_or_insert_with(Word::default);
                s.stack.push(Frame::default());
            }
            '$' if next == '{' || ident(next) || "@*".contains(next) => {
                let mut name = String::new();
                if next == '{' {
                    i += 1;
                    while i < chars.len() && chars[i].1 != '}' {
                        name.push(chars[i].1);
                        i += 1;
                    }
                    i += 1;
                    name = name.trim_start_matches(['#', '!']).chars().take_while(|c| ident(*c) || "@*".contains(*c)).collect();
                } else if next.is_ascii_digit() || "@*".contains(next) {
                    name.push(next);
                    i += 1;
                } else {
                    while i < chars.len() && ident(chars[i].1) {
                        name.push(chars[i].1);
                        i += 1;
                    }
                }
                s.push(REF);
                for c in name.chars() {
                    s.push(c);
                }
                s.push(REF_END);
            }
            '"' if quote.is_some() => s.top().quote = None,
            _ if quote.is_some() => s.push(c),
            '\'' | '"' => {
                s.top().quote = Some(c);
                s.top().word.get_or_insert_with(Word::default);
            }
            '#' if s.top().word.is_none() => {
                while i < chars.len() && chars[i].1 != '\n' {
                    i += 1;
                }
            }
            ' ' | '\t' | '\r' => s.end_word(),
            '|' | '&' if next == c => {
                i += 1;
                s.end_cmd(false);
            }
            '|' => {
                if next == '&' {
                    i += 1;
                }
                s.end_cmd(true);
            }
            '>' | '<' => {
                // Drop the descriptor in `2>`.
                if s.top().word.as_ref().is_some_and(|w| !w.text.is_empty() && w.text.chars().all(|c| c.is_ascii_digit())) {
                    s.top().word = None;
                }
                s.end_word();
                while i < chars.len() && "<>&|".contains(chars[i].1) {
                    i += 1;
                }
                s.top().redirect = true;
            }
            '&' if next == '>' => {}
            '&' | ';' | '\n' => s.end_cmd(false),
            '(' => {
                s.end_cmd(false);
                s.top().parens += 1;
            }
            ')' => {
                s.end_cmd(false);
                if s.top().parens > 0 {
                    s.top().parens -= 1;
                } else if s.stack.len() > 1 {
                    let inner = s.stack.pop().unwrap();
                    s.push('$');
                    if inner.held {
                        s.top().word.as_mut().unwrap().tainted = true;
                        s.top().cmd.fed = true;
                    }
                }
            }
            _ => s.push(c),
        }
    }
    while !s.stack.is_empty() {
        s.end_cmd(false);
        s.stack.pop();
    }
    s.cmds
}

fn refs(text: &str) -> Vec<&str> {
    text.split(REF).skip(1).filter_map(|r| r.split(REF_END).next()).collect()
}

fn program(word: &str) -> String {
    let base = word.rsplit(['/', '\\']).next().unwrap_or(word).to_lowercase();
    base.strip_suffix(".exe").unwrap_or(&base).to_string()
}

fn assigned(word: &str) -> Option<&str> {
    let (name, _) = word.split_once('=')?;
    let name = name.trim_end_matches('+');
    let name = name.split('[').next().unwrap_or(name);
    (!name.is_empty() && name.chars().all(ident) && !name.starts_with(|c: char| c.is_ascii_digit())).then_some(name)
}

/// What one interpreter invocation does with the values it gets.
#[derive(Default)]
struct Use {
    /// A value becomes code.
    code: bool,
    /// A value lands somewhere only plain values are safe.
    plain: bool,
    /// Code is read from standard input.
    stdin: bool,
}

fn family(name: &str) -> &str {
    let bare = name.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.');
    match bare {
        "sh" | "bash" | "zsh" | "dash" | "ksh" | "mksh" | "ash" | "csh" | "tcsh" | "fish" | "rbash" | "yash" => "shell",
        "python" | "pypy" | "ipython" => "python",
        "node" | "nodejs" | "bun" | "tsx" | "ts-node" => "node",
        "perl" | "ruby" | "jruby" | "osascript" | "lua" | "luajit" | "rscript" | "r" | "julia" | "elixir" | "groovy" | "irb" | "swift" => "script",
        "php" => "php",
        "awk" | "gawk" | "mawk" | "nawk" => "awk",
        "sed" | "gsed" => "sed",
        "ssh" | "autossh" | "mosh" | "rsh" | "watch" | "parallel" | "su" | "runuser" | "sg" | "pwsh" | "powershell" | "cmd" | "wsl" | "expect" | "tclsh" | "wish"
        | "sqlite" | "duckdb" | "psql" | "mysql" | "mariadb" | "mongosh" | "mongo" | "cqlsh" | "sqlcmd" | "clickhouse-client" | "gdb" | "lldb" | "vim" | "nvim" | "vi" | "ex" | "ed" | "emacs"
        | "at" | "batch" | "crontab" | "trap" | "alias" | "let" | "eval" | "source" | "fc" | "enable" => "all",
        "git" => "git",
        "make" | "gmake" => "make",
        "deno" => "deno",
        _ => "",
    }
}

fn usage(kind: &str, args: &[Word]) -> Use {
    let mut u = Use::default();
    let any = args.iter().any(|w| w.tainted);
    match kind {
        "all" => {
            u.code = any;
            u.stdin = true;
        }
        "shell" | "python" | "node" | "script" | "php" => {
            let letters = match kind {
                "shell" => "c",
                "python" => "c",
                "node" => "ep",
                "php" => "rRBE",
                _ => "eEc",
            };
            let takes = |w: &str| match kind {
                "shell" => matches!(w, "-o" | "+o" | "-O" | "+O" | "--rcfile" | "--init-file"),
                "python" => matches!(w, "-W" | "-X" | "-Q"),
                "node" => matches!(w, "-r" | "--require" | "--import" | "--loader" | "-C" | "--conditions" | "--env-file" | "--input-type"),
                "php" => matches!(w, "-d" | "-c"),
                _ => matches!(w, "-I" | "-r" | "-C" | "-l" | "-M"),
            };
            let mut i = 0;
            let mut code = false;
            let mut operand = false;
            while i < args.len() {
                let w = &args[i];
                let t = w.is();
                if t == "--" {
                    i += 1;
                    if let Some(w) = args.get(i) {
                        u.code |= w.tainted;
                        operand = true;
                    }
                    break;
                }
                if t == "-" || (kind == "shell" && w.has('s')) {
                    break;
                }
                if !(w.flag() || (kind == "shell" && t.starts_with('+'))) {
                    u.code |= w.tainted;
                    operand = true;
                    break;
                }
                // A value glued to an option, such as `-c{v}`.
                u.code |= w.tainted;
                let long = matches!(t, "--eval" | "--print" | "--command" | "--execute" | "--expression");
                if long || (w.short() && letters.chars().any(|c| w.has(c)) && !(kind == "script" && t == "-c")) {
                    code = true;
                    if let Some(next) = args.get(i + 1) {
                        u.code |= next.tainted;
                    }
                    if kind == "shell" {
                        // `bash -c -e 'code'` is legal too.
                        i += 1;
                        while args.get(i).is_some_and(Word::flag) {
                            i += 1;
                        }
                        if let Some(next) = args.get(i) {
                            u.code |= next.tainted;
                        }
                        break;
                    }
                    if matches!(kind, "python" | "node") {
                        break;
                    }
                    i += 2;
                    continue;
                }
                if kind == "python" && w.has('m') {
                    if let Some(m) = args.get(i + 1) {
                        u.code |= m.tainted || (matches!(m.is(), "timeit" | "pdb" | "code" | "cProfile") && any);
                    }
                    operand = true;
                    break;
                }
                i += if takes(t) { 2 } else { 1 };
            }
            u.stdin = !code && !operand;
        }
        "deno" => {
            if let Some(at) = args.iter().position(|w| !w.flag()) {
                u.code = args[at].tainted || (args[at].is() == "eval" && args[at + 1..].iter().find(|w| !w.flag()).is_some_and(|w| w.tainted));
            }
        }
        "awk" | "sed" => {
            let mut i = 0;
            let mut given = false;
            let mut hit = false;
            while i < args.len() {
                let w = &args[i];
                let t = w.is();
                let next = args.get(i + 1).is_some_and(|w| w.tainted);
                if t == "--" {
                    if !given {
                        hit |= next;
                    }
                    break;
                }
                if !w.flag() {
                    if !given {
                        hit |= w.tainted;
                    }
                    break;
                }
                if kind == "awk" {
                    if matches!(t, "-v" | "-F" | "--assign" | "--field-separator") {
                        i += 2;
                        continue;
                    }
                    if matches!(t, "-f" | "-e" | "-E" | "--file" | "--source" | "--exec") {
                        given = true;
                        hit |= next;
                        i += 2;
                        continue;
                    }
                    if !t.starts_with("-v") && !t.starts_with("-F") {
                        hit |= w.tainted;
                    }
                    given |= t.starts_with("-f") || t.starts_with("--file=") || t.starts_with("--source=");
                } else {
                    hit |= w.tainted;
                    if matches!(t, "--expression" | "--file") || w.has('e') || w.has('f') {
                        given = true;
                        hit |= next;
                        i += 2;
                        continue;
                    }
                    given |= t.starts_with("--expression=") || t.starts_with("--file=");
                }
                i += 1;
            }
            if kind == "awk" {
                u.code = hit;
            } else {
                u.plain = hit;
            }
        }
        "make" => u.plain = args.iter().any(|w| w.tainted && (w.text.contains('=') || w.flag())),
        "git" => {
            let mut i = 0;
            while let Some(w) = args.get(i).filter(|w| w.flag()) {
                let t = w.is();
                if t == "-c" || t == "--config-env" || t == "--exec-path" {
                    u.code |= args.get(i + 1).is_some_and(|w| w.tainted);
                    i += 1;
                } else if t == "-C" || t == "--git-dir" || t == "--work-tree" || t == "--namespace" {
                    i += 1;
                } else {
                    u.code |= w.tainted;
                }
                i += 1;
            }
            let sub = args.get(i).map_or("", Word::is);
            let rest = args.get(i + 1..).unwrap_or(&[]);
            let rest_any = rest.iter().any(|w| w.tainted);
            u.code |= match sub {
                "filter-branch" | "difftool" | "mergetool" | "daemon" | "instaweb" => rest_any,
                "submodule" => rest_any && rest.iter().any(|w| w.is() == "foreach"),
                "bisect" => rest_any && rest.iter().any(|w| w.is() == "run"),
                "send-email" => rest_any,
                _ => false,
            };
            for (n, w) in rest.iter().enumerate() {
                let t = w.is();
                let runs = ["--exec", "--upload-pack", "--receive-pack", "--open-files-in-pager", "--extcmd", "--config", "--template"].iter().any(|f| t.starts_with(f))
                    || (sub == "rebase" && w.has('x'))
                    || (sub == "grep" && w.has('O'))
                    || (matches!(sub, "clone" | "fetch" | "pull" | "ls-remote") && w.has('u'))
                    || (sub == "clone" && w.has('c'));
                if runs {
                    u.code |= w.tainted || (!t.contains('=') && rest.get(n + 1).is_some_and(|w| w.tainted));
                }
            }
        }
        _ => {}
    }
    u
}

/// Programs that run the command named in their arguments.
fn wraps(name: &str) -> bool {
    matches!(name, "sudo" | "doas" | "env" | "command" | "builtin" | "exec" | "nohup" | "nice" | "ionice" | "time" | "timeout" | "gtimeout" | "stdbuf" | "setsid" | "caffeinate" | "xargs" | "gxargs"
        | "flock" | "script" | "chroot" | "unshare" | "nsenter" | "strace" | "busybox" | "toybox" | "npx" | "bunx" | "pnpx" | "uvx" | "uv" | "poetry" | "pipenv" | "pdm" | "hatch" | "rye" | "conda" | "mamba" | "mise" | "asdf" | "direnv" | "dotenv" | "op" | "doppler" | "infisical"
        | "docker" | "podman" | "docker-compose" | "kubectl" | "oc" | "devbox" | "nix" | "nix-shell" | "bundle" | "find" | "gfind" | "fd" | "arch" | "chronic" | "unbuffer" | "firejail" | "systemd-run" | "taskset" | "chrt" | "entr" | "watchexec" | "cross-env" | "dotenvx" | "railway" | "fly" | "flyctl" | "heroku" | "gcloud" | "aws" | "az" | "vercel" | "pnpm" | "yarn" | "npm")
}

/// Whether values in this command must be plain. Errors when one would become code.
pub(super) fn check(text: &str, known: &dyn Fn(&str) -> bool, args_carry: bool) -> Result<bool> {
    let direct = mentions(text, known);
    // Heredoc bodies and backticks aren't scanned, so arguments alone aren't followed there.
    if !direct && (!args_carry || text.contains("<<") || text.contains('`')) {
        return Ok(false);
    }
    let refuse = |name: &str| {
        Err(err(format!(
            "a {{placeholder}} here would become code run by {name}. Pass it as data instead: a separate argument after the code (bash -c '… \"$1\"' _ {{name}}, python3 -c '…sys.argv[1]…' {{name}}, awk -v x={{name}} '…'), or read $MACRO_NAME from the environment inside that code."
        )))
    };
    let mut cmds = scan(text, known);
    let mut tainted: Vec<String> = Vec::new();
    if args_carry {
        tainted.extend(["1", "2", "3", "4", "5", "6", "7", "8", "9", "@", "*"].map(String::from));
    }
    let taint = |cmds: &mut Vec<Cmd>, tainted: &[String]| {
        for w in cmds.iter_mut().flat_map(|c| c.words.iter_mut()) {
            w.tainted |= refs(&w.text).iter().any(|r| tainted.iter().any(|t| t == r));
        }
    };
    // Follow values through variables. Substitutions come before their parent, so repeat.
    for _ in 0..3 {
        taint(&mut cmds, &tainted);
        let mut flowing = false;
        for c in &mut cmds {
            flowing = c.piped && flowing;
            let holds = flowing || c.fed || c.words.iter().any(|w| w.tainted);
            flowing = holds;
            if !holds {
                continue;
            }
            let words: Vec<&Word> = c.words.iter().skip_while(|w| keyword(w.is())).collect();
            let head = words.first().map_or("", |w| w.is());
            let mut add = |n: &str| {
                if !n.is_empty() && !tainted.iter().any(|t| t == n) {
                    tainted.push(n.to_string());
                }
            };
            match head {
                "for" | "select" => add(words.get(1).map_or("", |w| w.is())),
                "read" | "mapfile" | "readarray" | "getopts" => words[1..].iter().filter(|w| !w.flag()).for_each(|w| add(w.is())),
                "set" => ["1", "2", "3", "@", "*"].into_iter().for_each(&mut add),
                "printf" if words.get(1).is_some_and(|w| w.is() == "-v") => add(words.get(2).map_or("", |w| w.is())),
                "export" | "local" | "declare" | "typeset" | "readonly" => words[1..].iter().filter(|w| w.tainted).filter_map(|w| assigned(w.is())).for_each(&mut add),
                _ => words.iter().map_while(|w| assigned(w.is()).map(|n| (n, w.tainted))).filter(|(_, t)| *t).for_each(|(n, _)| add(n)),
            }
        }
    }
    taint(&mut cmds, &tainted);

    let mut plain = false;
    let mut flowing = false;
    for c in &cmds {
        flowing = (c.piped && flowing) || c.fed;
        let input = flowing;
        flowing |= c.words.iter().any(|w| w.tainted);
        let mut words = &c.words[..];
        while let Some(w) = words.first() {
            if keyword(w.is()) || assigned(w.is()).is_some() {
                words = &words[1..];
            } else {
                break;
            }
        }
        let Some(first) = words.first() else { continue };
        let name = program(first.is());
        if first.text.contains(VALUE) {
            return Err(err("a {placeholder} can't choose which command runs. Write the command out and pass the value as an argument."));
        }
        let args = &words[1..];
        let any = args.iter().any(|w| w.tainted);
        match name.as_str() {
            "." => {
                if args.first().is_some_and(|w| w.tainted) {
                    return refuse("source");
                }
            }
            "declare" | "typeset" | "local" | "export" | "readonly" if any && args.iter().any(|w| w.has('i') || w.has('n')) => return refuse(&name),
            "[[" if any && args.iter().any(|w| matches!(w.is(), "-eq" | "-ne" | "-lt" | "-le" | "-gt" | "-ge" | "-v")) => {
                return Err(err("a {placeholder} in a [[ … ]] numeric comparison is evaluated as code. Use [ … ] instead."));
            }
            "env" | "sudo" | "flock" | "script" | "nix-shell" | "npm" | "npx" | "pnpm" | "watchexec" => {
                for (n, w) in args.iter().enumerate() {
                    let t = w.is();
                    let runs = match name.as_str() {
                        "env" => w.has('S') || t.starts_with("--split-string"),
                        "sudo" => w.has('s') || w.has('i') || t == "--shell" || t == "--login",
                        "nix-shell" => t == "--run" || t == "--command",
                        "npm" | "npx" | "pnpm" => t == "-c" || t == "--call" || t.starts_with("--call=") || t == "--shell-mode",
                        "watchexec" => true,
                        _ => w.has('c') || t.starts_with("--command"),
                    };
                    if runs && (w.tainted || (matches!(name.as_str(), "sudo" | "watchexec") || t == "--shell-mode") && any || args.get(n + 1).is_some_and(|w| w.tainted)) {
                        return refuse(&name);
                    }
                }
            }
            "tar" | "gtar" | "bsdtar" | "rsync" | "rg" | "scp" | "man" | "zip" => {
                for (n, w) in args.iter().enumerate() {
                    let t = w.is();
                    let runs = ["--to-command", "--use-compress-program", "--checkpoint-action", "--rsh", "--rsync-path", "--pre", "--pager", "--unzip-command", "--info-script", "--new-volume-script"].iter().any(|f| t.starts_with(f))
                        || match name.as_str() {
                            "rsync" => w.has('e'),
                            "scp" => w.has('S') || w.has('o'),
                            "man" => w.has('P') || w.has('H'),
                            "zip" => t == "-TT",
                            "rg" => false,
                            _ => w.has('I') || w.has('F'),
                        };
                    if runs && (w.tainted || (!t.contains('=') && args.get(n + 1).is_some_and(|w| w.tainted))) {
                        return refuse(&name);
                    }
                }
            }
            _ => {}
        }
        let mut spots = vec![0];
        if wraps(&name) {
            for (n, w) in words.iter().enumerate().skip(1) {
                let inner = program(w.is());
                let kind = family(&inner);
                // `find . -name sh` and `npm run watch` run no interpreter.
                let plausible = match name.as_str() {
                    "find" | "gfind" => matches!(words[n - 1].is(), "-exec" | "-execdir" | "-ok" | "-okdir"),
                    "npm" | "pnpm" | "yarn" => args.first().is_some_and(|a| matches!(a.is(), "exec" | "x" | "dlx")),
                    _ => true,
                };
                if plausible && !kind.is_empty() && !matches!(inner.as_str(), "at" | "r" | "ed" | "ex" | "sg" | "fc" | "let" | "source" | "enable" | "alias" | "trap" | "batch" | "swift") {
                    spots.push(n);
                    if kind != "git" {
                        break;
                    }
                }
            }
        }
        let xargs = words.iter().any(|w| program(w.is()).ends_with("xargs"));
        for n in spots {
            let inner = program(words[n].is());
            let kind = family(&inner);
            if kind.is_empty() {
                continue;
            }
            let mut rest = words[n + 1..].to_vec();
            if xargs && input {
                // xargs splices its input into the arguments.
                let mark = words[..n].windows(2).find(|p| p[0].is() == "-I").map(|p| p[1].text.clone()).or_else(|| words[..n].iter().find_map(|w| w.text.strip_prefix("-I").filter(|m| !m.is_empty()).map(String::from))).or_else(|| words[..n].iter().any(|w| w.is() == "-i" || w.text.starts_with("--replace")).then(|| "{}".to_string()));
                if let Some(mark) = mark {
                    for w in rest.iter_mut().filter(|w| w.text.contains(&mark)) {
                        w.tainted = true;
                    }
                }
            }
            let u = usage(kind, &rest);
            let stdin = u.stdin && input && !matches!(inner.as_str(), "trap" | "alias" | "let" | "eval" | "watch" | "fc" | "enable" | "source" | "ssh");
            if u.code || stdin {
                return refuse(&inner);
            }
            plain |= u.plain;
        }
    }
    Ok(plain)
}

fn keyword(word: &str) -> bool {
    matches!(word, "if" | "then" | "else" | "elif" | "do" | "while" | "until" | "!" | "{" | "}")
}

/// Values that stay inert inside sed expressions and make assignments.
pub(super) fn plain(value: &str) -> bool {
    value.chars().all(|c| c.is_ascii_alphanumeric() || "._-:@+=,".contains(c))
}
