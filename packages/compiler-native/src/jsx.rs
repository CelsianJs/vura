//! JSX import prepender.
//!
//! Prepends the What Framework runtime import line before source is handed to
//! esbuild or another JSX bundler. Full AST JSX lowering is delegated to the
//! downstream bundler rather than performed here.

use crate::TransformResult;

fn escape_single_quoted_specifier(specifier: &str) -> String {
    specifier
        .replace('\\', "\\\\")
        .replace('\'', "\\'")
        .replace(['\r', '\n', '\u{2028}', '\u{2029}'], "")
}

/// Prepend the configured JSX runtime import to `source`.
pub fn transform(
    source: &str,
    jsx_import_source: &str,
    production: bool,
) -> anyhow::Result<TransformResult> {
    let safe_source = escape_single_quoted_specifier(jsx_import_source);
    let import_line = if production {
        format!(
            "import {{ template, insert, createComponent }} from '{}/server';\n",
            safe_source
        )
    } else {
        format!(
            "import {{ jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment }} from '{}/jsx-runtime';\n",
            safe_source
        )
    };

    Ok(TransformResult {
        code: format!("{}{}", import_line, source),
        map: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepends_dev_jsx_runtime_import() {
        let res = transform("export default () => <div/>;", "what-framework", false);
        assert!(res.is_ok());
        if let Ok(out) = res {
            assert!(out.code.starts_with(
                "import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from 'what-framework/jsx-runtime';\n"
            ));
            assert!(out.code.ends_with("export default () => <div/>;"));
            assert!(out.map.is_none());
        }
    }

    #[test]
    fn prepends_production_server_import() {
        let res = transform("export default () => <div/>;", "@celsian/vura-core", true);
        assert!(res.is_ok());
        if let Ok(out) = res {
            assert!(out.code.starts_with(
                "import { template, insert, createComponent } from '@celsian/vura-core/server';\n"
            ));
        }
    }

    #[test]
    fn escapes_quotes_backslashes_and_newlines_in_import_source() {
        let res = transform("<div/>", "pkg';\nalert(1)//\\", false);
        assert!(res.is_ok());
        if let Ok(out) = res {
            assert!(out
                .code
                .contains("from 'pkg\\';alert(1)//\\\\/jsx-runtime';\n"));
            assert!(!out.code.contains("\nalert(1)"));
        }
    }
}
