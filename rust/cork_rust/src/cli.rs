// Cork — CLI argument parser, NODE_OPTIONS tokenizer, and process.argv/execArgv
// builder in safe Rust. Zero external crate dependencies; x86_64 & linux-x32 safe.

#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CliAction {
    Run = 0,
    PrintHelp = 1,
    PrintVersion = 2,
    ErrorExit = 3,
}

#[derive(Clone, Debug)]
pub struct CliConfig {
    pub action: CliAction,
    pub exit_code: i32,
    pub error_message: String,
    pub expose_gc: bool,
    pub allow_require_esm: bool,
    pub jitless: bool,
    pub eval_mode: bool,
    pub interactive_mode: bool,
    pub print_eval: bool,
    pub check_syntax: bool,
    pub package_map_path: String,
    pub input_type: String,
    pub eval_code: String,
    pub process_title: String,
    pub script: String,
    pub preload_modules: Vec<String>,
    pub preload_esm: Vec<String>,
    pub script_args: Vec<String>,
    pub net_flags: Vec<String>,
}

impl Default for CliConfig {
    fn default() -> Self {
        Self {
            action: CliAction::Run,
            exit_code: 0,
            error_message: String::new(),
            expose_gc: false,
            allow_require_esm: true,
            jitless: false,
            eval_mode: false,
            interactive_mode: false,
            print_eval: false,
            check_syntax: false,
            package_map_path: String::new(),
            input_type: String::new(),
            eval_code: String::new(),
            process_title: String::new(),
            script: String::new(),
            preload_modules: Vec::new(),
            preload_esm: Vec::new(),
            script_args: Vec::new(),
            net_flags: Vec::new(),
        }
    }
}

pub fn tokenize_node_options(env_opts: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    for c in env_opts.chars() {
        if let Some(q) = quote {
            if c == q {
                quote = None;
            } else {
                cur.push(c);
            }
        } else if c == '\'' || c == '"' {
            quote = Some(c);
        } else if matches!(c, ' ' | '\t' | '\n' | '\r') {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push(c);
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

pub fn build_check_syntax_code(script: &str) -> String {
    let mut escaped = String::with_capacity(script.len() + 8);
    for ch in script.chars() {
        if ch == '\\' || ch == '\'' {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    format!(
        "const fs = require('fs'), path = require('path');\
         const f = path.resolve('{}');\
         let src = fs.readFileSync(f, 'utf8');\
         if (src.startsWith('#!')) src = '//' + src.slice(2);\
         new Function('exports', 'require', 'module', '__filename', '__dirname', src);",
        escaped
    )
}

pub fn parse_cli(argv0: &str, argv: &[String], node_options: Option<&str>) -> CliConfig {
    let mut cfg = CliConfig::default();

    let mut raw_args: Vec<String> = Vec::new();
    if let Some(env_opts) = node_options {
        raw_args.extend(tokenize_node_options(env_opts));
    }
    raw_args.extend(argv.iter().cloned());

    let mut i: usize = 0;
    while i < raw_args.len() {
        let arg = raw_args[i].clone();
        if arg == "--" {
            i += 1;
            break;
        }
        if arg == "-h" || arg == "--help" {
            cfg.action = CliAction::PrintHelp;
            return cfg;
        }
        if arg == "-v" || arg == "--version" {
            cfg.action = CliAction::PrintVersion;
            return cfg;
        }
        if arg == "-c" || arg == "--check" {
            cfg.check_syntax = true;
            i += 1;
            continue;
        }
        if matches!(
            arg.as_str(),
            "-e" | "--eval" | "-p" | "--print" | "-pe" | "-ep"
        ) {
            if i + 1 >= raw_args.len() {
                cfg.action = CliAction::ErrorExit;
                cfg.exit_code = 9;
                cfg.error_message = format!("{}: {} requires an argument\n", argv0, arg);
                return cfg;
            }
            cfg.eval_mode = true;
            if matches!(arg.as_str(), "-p" | "--print" | "-pe" | "-ep") {
                cfg.print_eval = true;
            }
            if (arg == "-e" || arg == "--eval") && raw_args[i + 1] == "-p" {
                cfg.action = CliAction::ErrorExit;
                cfg.exit_code = 9;
                cfg.error_message = format!("{}: {} requires an argument\n", argv0, arg);
                return cfg;
            }
            i += 1;
            cfg.eval_code = raw_args[i].clone();
            i += 1;
            continue;
        }
        if let Some(code) = arg.strip_prefix("--eval=") {
            cfg.eval_mode = true;
            cfg.eval_code = code.to_string();
            i += 1;
            continue;
        }
        if arg == "--input-type" || arg.starts_with("--input-type=") {
            let val = if arg == "--input-type" {
                if i + 1 >= raw_args.len() {
                    cfg.action = CliAction::ErrorExit;
                    cfg.exit_code = 9;
                    cfg.error_message = "error: --input-type requires an argument\n".to_string();
                    return cfg;
                }
                i += 1;
                raw_args[i].clone()
            } else {
                arg[13..].to_string()
            };
            if val != "commonjs" && val != "module" {
                cfg.action = CliAction::ErrorExit;
                cfg.exit_code = 1;
                cfg.error_message = format!(
                    "--input-type must be \"commonjs\" or \"module\" (got {})\n",
                    val
                );
                return cfg;
            }
            cfg.net_flags.push(format!("--input-type={}", val));
            cfg.input_type = val;
            i += 1;
            continue;
        }
        if arg == "-i" || arg == "--interactive" {
            cfg.interactive_mode = true;
            i += 1;
            continue;
        }
        if arg == "--expose-gc" || arg == "--expose_gc" {
            cfg.expose_gc = true;
            i += 1;
            continue;
        }
        if arg == "--jitless" {
            cfg.jitless = true;
            cfg.net_flags.push("--jitless".to_string());
            i += 1;
            continue;
        }
        if matches!(
            arg.as_str(),
            "--force-node-api-uncaught-exceptions-policy"
                | "--no-force-node-api-uncaught-exceptions-policy"
                | "--no-concurrent-array-buffer-sweeping"
                | "--gc-global"
                | "--napi-modules"
        ) || arg.starts_with("--gc-interval=")
            || arg.starts_with("--gc_interval=")
        {
            cfg.net_flags.push(arg);
            i += 1;
            continue;
        }
        if arg == "--require" || arg == "-r" {
            if i + 1 >= raw_args.len() {
                cfg.action = CliAction::ErrorExit;
                cfg.exit_code = 1;
                cfg.error_message = format!("error: {} requires an argument\n", arg);
                return cfg;
            }
            i += 1;
            cfg.preload_modules.push(raw_args[i].clone());
            i += 1;
            continue;
        }
        if arg == "--import" {
            if i + 1 >= raw_args.len() {
                cfg.action = CliAction::ErrorExit;
                cfg.exit_code = 1;
                cfg.error_message = "error: --import requires an argument\n".to_string();
                return cfg;
            }
            i += 1;
            cfg.preload_esm.push(raw_args[i].clone());
            i += 1;
            continue;
        }
        if let Some(m) = arg.strip_prefix("--import=") {
            cfg.preload_esm.push(m.to_string());
            i += 1;
            continue;
        }
        if arg == "--env-file" || arg == "--env-file-if-exists" {
            if i + 1 >= raw_args.len() {
                cfg.action = CliAction::ErrorExit;
                cfg.exit_code = 9;
                cfg.error_message = format!("error: {} requires an argument\n", arg);
                return cfg;
            }
            i += 1;
            cfg.net_flags.push(format!("{}={}", arg, raw_args[i]));
            i += 1;
            continue;
        }
        if arg.starts_with("--env-file=") || arg.starts_with("--env-file-if-exists=") {
            cfg.net_flags.push(arg);
            i += 1;
            continue;
        }
        if arg == "--experimental-package-map" {
            if i + 1 >= raw_args.len() {
                cfg.action = CliAction::ErrorExit;
                cfg.exit_code = 9;
                cfg.error_message =
                    "error: --experimental-package-map requires an argument\n".to_string();
                return cfg;
            }
            i += 1;
            cfg.package_map_path = raw_args[i].clone();
            cfg.net_flags
                .push(format!("{}={}", arg, cfg.package_map_path));
            i += 1;
            continue;
        }
        if let Some(p) = arg.strip_prefix("--experimental-package-map=") {
            cfg.package_map_path = p.to_string();
            cfg.net_flags.push(arg);
            i += 1;
            continue;
        }
        if arg == "--experimental-require-module" {
            cfg.allow_require_esm = true;
            cfg.net_flags.push(arg);
            i += 1;
            continue;
        }
        if arg == "--no-experimental-require-module" {
            cfg.allow_require_esm = false;
            cfg.net_flags.push(arg);
            i += 1;
            continue;
        }
        if arg == "--conditions" || arg == "-C" {
            cfg.net_flags.push(arg);
            if i + 1 < raw_args.len() {
                cfg.net_flags.push(raw_args[i + 1].clone());
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }
        if arg.starts_with("--conditions=") {
            cfg.net_flags.push(arg);
            i += 1;
            continue;
        }
        if arg == "--trace-require-module" || arg.starts_with("--trace-require-module=") {
            cfg.net_flags.push(arg);
            i += 1;
            continue;
        }
        if matches!(
            arg.as_str(),
            "--experimental-print-required-tla"
                | "--no-experimental-print-required-tla"
                | "--experimental-detect-module"
                | "--no-experimental-detect-module"
                | "--experimental-vm-modules"
                | "--no-experimental-modules"
                | "--experimental-stream-iter"
                | "--experimental-import-meta-resolve"
                | "--no-experimental-import-meta-resolve"
                | "--preserve-symlinks"
                | "--preserve-symlinks-main"
                | "--tls-min-v1.0"
                | "--tls-min-v1.1"
                | "--tls-min-v1.2"
                | "--tls-min-v1.3"
                | "--tls-max-v1.2"
                | "--tls-max-v1.3"
                | "--use-bundled-ca"
                | "--no-use-bundled-ca"
                | "--use-system-ca"
                | "--no-use-system-ca"
                | "--use-openssl-ca"
                | "--no-use-openssl-ca"
                | "--test-udp-no-try-send"
                | "--insecure-http-parser"
                | "--noconcurrent_recompilation"
                | "--no-concurrent-recompilation"
        ) {
            cfg.net_flags.push(arg);
            i += 1;
            continue;
        }
        if matches!(
            arg.as_str(),
            "--no-network-family-autoselection"
                | "--no-warnings"
                | "--no-deprecation"
                | "--pending-deprecation"
                | "--throw-deprecation"
                | "--trace-warnings"
                | "--trace-deprecation"
                | "--enable-source-maps"
                | "--use-strict"
                | "--abort-on-uncaught-exception"
        ) || arg.starts_with("--redirect-warnings=")
            || arg.starts_with("--disable-warning=")
            || arg.starts_with("--title=")
        {
            if let Some(t) = arg.strip_prefix("--title=") {
                cfg.process_title = t.to_string();
            }
            cfg.net_flags.push(arg);
            i += 1;
            continue;
        }
        if arg == "--max-http-header-size" || arg.starts_with("--max-http-header-size=") {
            let value = if arg == "--max-http-header-size" {
                if i + 1 >= raw_args.len() {
                    cfg.action = CliAction::ErrorExit;
                    cfg.exit_code = 9;
                    cfg.error_message =
                        "error: --max-http-header-size requires an argument\n".to_string();
                    return cfg;
                }
                i += 1;
                raw_args[i].clone()
            } else {
                arg[23..].to_string()
            };
            let valid = !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit());
            if !valid {
                cfg.action = CliAction::ErrorExit;
                cfg.exit_code = 9;
                cfg.error_message = format!(
                    "Error: --max-http-header-size must be a positive integer. Received {}\n",
                    value
                );
                return cfg;
            }
            cfg.net_flags
                .push(format!("--max-http-header-size={}", value));
            i += 1;
            continue;
        }
        if let Some(value) = arg.strip_prefix("--network-family-autoselection-attempt-timeout=") {
            let mut valid = !value.is_empty();
            let mut parsed: i64 = 0;
            for b in value.bytes() {
                if !b.is_ascii_digit() {
                    valid = false;
                    break;
                }
                parsed = parsed * 10 + i64::from(b - b'0');
                if parsed > 2_147_483_647 {
                    valid = false;
                    break;
                }
            }
            if !valid {
                cfg.action = CliAction::ErrorExit;
                cfg.exit_code = 9;
                cfg.error_message = format!(
                    "Error: The value of --network-family-autoselection-attempt-timeout must be a positive number. Received {}\n",
                    value
                );
                return cfg;
            }
            cfg.net_flags.push(arg);
            i += 1;
            continue;
        }
        // First non-option arg is the script.
        break;
    }

    if i < raw_args.len() {
        cfg.script = raw_args[i].clone();
        i += 1;
    }
    while i < raw_args.len() {
        cfg.script_args.push(raw_args[i].clone());
        i += 1;
    }

    cfg
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_eval_and_flags() {
        let args: Vec<String> = vec![
            "--expose-gc".into(),
            "--jitless".into(),
            "-r".into(),
            "./preload.js".into(),
            "-p".into(),
            "1 + 2".into(),
            "arg1".into(),
        ];
        let cfg = parse_cli("cork", &args, Some("--no-warnings '--title=my app'"));
        assert_eq!(cfg.action, CliAction::Run);
        assert!(cfg.expose_gc);
        assert!(cfg.jitless);
        assert!(cfg.eval_mode);
        assert!(cfg.print_eval);
        assert_eq!(cfg.eval_code, "1 + 2");
        assert_eq!(cfg.process_title, "my app");
        assert_eq!(cfg.preload_modules, vec!["./preload.js"]);
        assert_eq!(cfg.script, "arg1");
    }

    #[test]
    fn rejects_invalid_header_size_and_input_type() {
        let a1 = vec!["--max-http-header-size=abc".to_string()];
        let c1 = parse_cli("cork", &a1, None);
        assert_eq!(c1.action, CliAction::ErrorExit);
        assert_eq!(c1.exit_code, 9);

        let a2 = vec!["--input-type=xml".to_string()];
        let c2 = parse_cli("cork", &a2, None);
        assert_eq!(c2.action, CliAction::ErrorExit);
        assert_eq!(c2.exit_code, 1);
    }
}
