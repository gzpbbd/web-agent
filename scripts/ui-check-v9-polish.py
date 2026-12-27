"""Browser checks for the v8 mobile polish + provider-preset add-model flow.

Covers (390x844 touch viewport):
  - composer controls sit on one tidy row (pills + fixed send) instead of two
  - the todo/plan list docks above the composer (collapsed bar, expand upward),
    not at the top of the transcript
  - 设置 → 模型 → 添加模型: provider cards → API key → 拉取模型列表 (real DeepSeek key)
    → pick a model (id / name / context window auto-filled) → save → delete
  - a wrong key falls back to preset models and reports the provider error

Requires: admin (4330) + engine (4100) + Vite (5190), DEEPSEEK_API_KEY in the env
or repo .env, Playwright. Run: python scripts/ui-check-v9-polish.py
(screenshots -> .local-artifacts/ui-v9/)
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path

from playwright.sync_api import Page, sync_playwright

BASE = os.environ.get("WEB_URL", "http://127.0.0.1:5190")
ADMIN = os.environ.get("ADMIN_URL", "http://127.0.0.1:4330")
DB = os.environ.get("UI_DB", "webagent")
ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / ".local-artifacts" / "ui-v9"
OUT.mkdir(parents=True, exist_ok=True)

passed = 0


def ok(name: str) -> None:
    global passed
    passed += 1
    print(f"  PASS {name}")


def shot(page: Page, name: str) -> None:
    page.screenshot(path=str(OUT / name), full_page=False)


def psql(sql: str) -> str:
    result = subprocess.run(
        ["docker", "exec", "webagent-postgres", "psql", "-U", "webagent", "-d", DB, "-tAc", sql],
        capture_output=True, text=True, encoding="utf8", check=True,
    )
    return result.stdout.strip()


def deepseek_key() -> str:
    key = os.environ.get("DEEPSEEK_API_KEY", "").strip()
    if key:
        return key
    for env_file in (ROOT / ".env", ROOT.parent / "web-agent" / ".env"):
        if env_file.exists():
            match = re.search(r"^DEEPSEEK_API_KEY=(.+)$", env_file.read_text(encoding="utf-8"), re.M)
            if match:
                return match.group(1).strip()
    raise SystemExit("DEEPSEEK_API_KEY 未配置（环境变量或 web-agent/.env）")


def admin_post(path: str, payload: dict) -> dict:
    request = urllib.request.Request(
        ADMIN + path,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "x-user-id": "usr_alice"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read().decode("utf-8"))


def main() -> None:
    key = deepseek_key()
    thread_id = psql(
        "select c.id from admin_conversations c join engine_threads t on t.id = c.id "
        "where c.user_id = 'usr_alice' and t.plan is not null order by c.updated_at desc limit 1"
    )
    assert thread_id, "alice 需要一个带 plan 的会话来验证计划条"

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        ctx = browser.new_context(
            viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale="zh-CN"
        )
        page = ctx.new_page()
        page.on("dialog", lambda dialog: dialog.accept())
        page.goto(BASE, wait_until="networkidle")
        page.get_by_label("用户名或邮箱").fill("alice")
        page.get_by_label("密码").fill("webagent123")
        page.get_by_role("button", name="登录").click()
        page.locator(".composer").wait_for(state="visible", timeout=20_000)
        page.wait_for_timeout(500)
        shot(page, "v9-01-composer.png")

        # 1) 输入区：一行 chips + 固定发送
        metrics = page.evaluate(
            """() => {
              const center = (el) => { const r = el.getBoundingClientRect(); return Math.round(r.top + r.height / 2); };
              const tools = document.querySelector('.composer-tools');
              const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
              return {
                attach: center(document.querySelector('.attach-button')),
                workspace: center(document.querySelector('.composer-tools .app-select-trigger, .composer-tools .ws-trigger')),
                model: center(document.querySelector('.toolbar-model .app-select-trigger')),
                send: center(document.querySelector('.send-button')),
                tools: box(tools),
                modelChip: box(document.querySelector('.toolbar-model .app-select-trigger')),
                scrollable: tools.scrollWidth > tools.clientWidth,
                overflow: document.documentElement.scrollWidth - window.innerWidth,
              };
            }"""
        )
        centers = [metrics["attach"], metrics["workspace"], metrics["model"], metrics["send"]]
        assert max(centers) - min(centers) <= 2, metrics
        assert metrics["overflow"] <= 0, metrics
        # 模型 chip 至少露出绝大部分（右边缘离滚动区右边缘不超过 24px 的渐隐区）
        assert metrics["modelChip"]["right"] <= metrics["tools"]["right"] + 24, metrics
        ok("composer keeps attach / workspace / model / send on one row (chips scroll for the rest)")

        # 2) 计划条：贴输入区上方、默认收起、点开向上展开
        page.goto(f"{BASE}/c/{thread_id}", wait_until="networkidle")
        page.locator(".message").first.wait_for(state="visible", timeout=20_000)
        page.wait_for_timeout(600)
        assert page.locator(".chat-column .plan-panel").count() == 0, "计划不应该再占对话顶部"
        dock = page.locator(".plan-dock")
        dock.wait_for(state="visible")
        assert page.locator(".plan-list").count() == 0, "默认应收起"
        assert "计划" in page.locator(".plan-bar").first.inner_text()
        dock_box = dock.bounding_box()
        composer_box = page.locator(".composer-zone").bounding_box()
        assert dock_box and composer_box and abs((dock_box["y"] + dock_box["height"]) - composer_box["y"]) <= 2
        shot(page, "v9-02-plan-bar.png")
        page.locator(".plan-bar").click()
        page.locator(".plan-list").wait_for(state="visible")
        assert page.locator(".plan-list li").count() >= 2
        shot(page, "v9-03-plan-expanded.png")
        page.locator(".plan-bar").click()
        page.locator(".plan-list").wait_for(state="detached")
        ok("plan docks above the composer: collapsed bar by default, expands upward on tap")

        # 3) 添加模型：选厂商 → 填 key → 拉取 → 选模型 → 保存 → 删除
        page.get_by_role("button", name="打开侧栏").click()
        page.locator(".sidebar.open").wait_for(state="visible")
        page.get_by_role("button", name="账号菜单").click()
        page.get_by_role("menuitem", name="设置").click()
        page.locator(".settings-modal").wait_for(state="visible")
        page.locator(".settings-nav button", has_text="模型").click()
        page.get_by_role("button", name="添加模型").click()
        page.locator(".provider-grid").wait_for(state="visible")
        cards = page.locator(".provider-card").all_inner_texts()
        assert len(cards) >= 9 and any("自定义" in text for text in cards), cards
        shot(page, "v9-04-provider-grid.png")
        page.locator(".provider-card", has_text="DeepSeek").first.click()
        assert page.get_by_label("Base URL").input_value() == "https://api.deepseek.com"
        page.locator('input[type="password"]').fill(key)
        page.get_by_role("button", name="拉取模型列表").click()
        page.locator(".model-pick").first.wait_for(state="visible", timeout=30_000)
        picks = " | ".join(page.locator(".model-pick").all_inner_texts())
        assert "deepseek-v4-pro" in picks, picks
        shot(page, "v9-05-model-list.png")
        page.locator(".model-pick", has_text="deepseek-v4-pro").click()
        assert page.get_by_label("模型 ID").input_value() == "deepseek-v4-pro"
        assert page.get_by_label("显示名称").input_value() == "DeepSeek-V4-Pro"
        assert int(page.get_by_label("上下文窗口").input_value()) >= 100_000
        page.get_by_role("button", name="保存").click()
        page.locator(".model-row", has_text="DeepSeek-V4-Pro").wait_for(state="visible", timeout=20_000)
        shot(page, "v9-06-model-saved.png")
        page.get_by_role("button", name="删除模型 DeepSeek-V4-Pro").click()
        page.wait_for_timeout(800)
        assert page.locator(".model-row", has_text="DeepSeek-V4-Pro").count() == 0
        ok("add-model: pick provider → key only → live model list → auto-filled fields → saved")

        # 4) 错 key：回退到预设列表并带上厂商报错
        result = admin_post(
            "/api/models/discover",
            {"providerId": "deepseek", "baseUrl": "https://api.deepseek.com", "apiKey": "sk-invalid-for-test"},
        )
        assert result["source"] == "preset" and result["models"] and "401" in result.get("error", ""), result
        ok("a wrong API key falls back to the preset model list and reports the provider error")
        browser.close()

    print(f"\n{passed} checks passed · screenshots in {OUT}")


if __name__ == "__main__":
    main()
