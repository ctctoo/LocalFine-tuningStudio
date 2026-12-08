//! FineTune Studio 桌面壳（Tauri 2）。
//!
//! 定位（见 docs/ARCHITECTURE.md ADR-001）：
//! 本壳**只负责窗口与加载页面**，不含任何业务逻辑。业务在独立 Core 进程中。
//! 因此壳的语言选型（Rust）与业务无关，未来替换壳不影响前端与核心。
//!
//! 运行前提：Core 已在 127.0.0.1:7317 监听。
//!   - 开发：`npm run dev`（Core + Vite 一起启动）
//!   - 生产：`npm start` 先拉起 Core，再启动本壳
//!
//! 注意：当前开发机无 Rust/MSVC 工具链，本文件未在本机编译验证。
//! 工具链就绪后：`npm run tauri build`。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

fn core_url() -> String {
    std::env::var("FT_CORE_URL").unwrap_or_else(|_| "http://127.0.0.1:7317".to_string())
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let url = core_url();
            println!("[shell] loading {url}");
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url.parse()?))
                .title("FineTune Studio")
                .inner_size(1440.0, 900.0)
                .min_inner_size(1120.0, 700.0)
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running FineTune Studio shell");
}
