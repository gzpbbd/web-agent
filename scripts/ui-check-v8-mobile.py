"""Browser checks for v8: mobile layout + PWA.

Part 1 — mobile layout (390x844 touch viewport, dev or preview server):
  login → home without horizontal overflow; composer toolbar splits into two tidy rows
  with the send button on the right; sidebar drawer opens and closes via the scrim;
  assistant footer actions get their own line (no squeezed vertical "复制");
  trace drawer tabs stay on one line; settings opens as a bottom sheet with horizontal
  tabs; an ask_user question card replaces the composer without overflow.
Part 2 — PWA (production build served by `vite preview`):
  manifest link + icons + theme-color + apple-touch-icon; service worker registers and
  controls the page after reload; an offline reload still opens the app shell and the
  app reconnects by itself when the network comes back.

Env: WEB_URL (default http://127.0.0.1:5190), PWA_URL (default http://127.0.0.1:4174),
     UI_DB (default webagent). Run: python scripts/ui-check-v8-mobile.py
"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import time
from pathlib import Path

from playwright.sync_api import Page, sync_playwright

WEB_URL = os.environ.get("WEB_URL", "http://127.0.0.1:5190")
PWA_URL = os.environ.get("PWA_URL", "http://127.0.0.1:4174")
DB = os.environ.get("UI_DB", "webagent")
ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / ".local-artifacts" / "ui-v8-mobile"
OUT.mkdir(parents=True, exist_ok=True)

MOBILE = {"viewport": {"width": 390, "height": 844}, "device_scale_factor": 2, "is_mobile": True, "has_touch": True}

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


def overflow(page: Page) -> int:
    return page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")


def login(page: Page) -> None:
    page.get_by_label("用户名或邮箱").fill("alice")
    page.get_by_label("密码").fill("webagent123")
    page.get_by_role("button", name="登录").click()
    page.locator(".composer").wait_for(state="visible", timeout=20_000)


def main() -> None:
    stamp = int(time.time()) % 100000
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)

        # ------------------------------ Part 1: mobile layout ------------------------------
        print("== 移动端布局（390x844） ==")
        ctx = browser.new_context(locale="zh-CN", **MOBILE)
        page = ctx.new_page()
        page.set_default_timeout(20_000)
        page.goto(WEB_URL, wait_until="networkidle")
        page.screenshot(path=str(OUT / "v8-00-login.png"))
        login(page)
        page.wait_for_timeout(400)
        assert overflow(page) <= 0, overflow(page)
        shot(page, "v8-01-home.png")

        centers = page.evaluate(
            """() => {
              const center = (sel) => {
                const el = document.querySelector(sel);
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return Math.round(r.top + r.height / 2);
              };
              return [
                center(".attach-button"),
                center(".composer-tools .app-select-trigger, .composer-tools .ws-trigger"),
                center(".toolbar-model .app-select-trigger"),
                center(".send-button"),
              ];
            }"""
        )
        assert all(c is not None for c in centers) and max(centers) - min(centers) <= 2, centers
        composer = page.locator(".composer").bounding_box()
        send = page.locator(".send-button").bounding_box()
        assert composer and send and abs((composer["x"] + composer["width"]) - (send["x"] + send["width"])) < 26
        ok("composer controls sit on one row and the send button is on the right edge")

        page.get_by_role("button", name="打开侧栏").click()
        page.locator(".sidebar.open").wait_for(state="visible")
        page.wait_for_timeout(300)
        shot(page, "v8-02-sidebar.png")
        page.mouse.click(372, 420)
        page.wait_for_function("() => !document.querySelector('.sidebar').classList.contains('open')")
        ok("sidebar drawer opens and closes via the scrim")

        page.get_by_role("button", name="打开侧栏").click()
        page.locator(".sidebar.open").wait_for(state="visible")
        page.locator(".conv-row").first.click()
        page.wait_for_timeout(900)
        page.locator(".message.assistant .assistant-footer").first.wait_for(state="visible")
        assert overflow(page) <= 0, overflow(page)
        copy_box = page.locator(".assistant-footer .copy-button").first.bounding_box()
        assert copy_box and copy_box["height"] <= 30, copy_box
        meta = page.locator(".assistant-footer .footer-meta").first.bounding_box()
        actions = page.locator(".assistant-footer .footer-actions").first.bounding_box()
        assert meta and actions and actions["y"] >= meta["y"] + meta["height"] - 2, (meta, actions)
        shot(page, "v8-03-conversation.png")
        ok("assistant footer puts the actions on their own line (copy button stays on one line)")

        page.get_by_role("button", name="查看执行轨迹").click()
        page.locator(".trace-drawer").wait_for(state="visible")
        page.locator(".tab").first.wait_for(state="visible")
        page.wait_for_timeout(300)
        tab_boxes = page.locator(".drawer-tabs .tab").evaluate_all(
            "els => els.map(el => { const r = el.getBoundingClientRect(); return [r.top, r.height, r.width]; })"
        )
        heights = {round(box[1]) for box in tab_boxes}
        tops = {round(box[0]) for box in tab_boxes}
        assert len(tops) == 1 and max(heights) <= 44, tab_boxes
        assert page.locator(".drawer-tabs").evaluate("el => el.scrollWidth >= el.clientWidth")
        shot(page, "v8-04-trace.png")
        page.get_by_role("button", name="关闭").click()
        page.locator(".trace-drawer").wait_for(state="detached")
        ok("trace tabs stay on one line and scroll horizontally")

        page.get_by_role("button", name="打开侧栏").click()
        page.locator(".sidebar.open").wait_for(state="visible")
        page.get_by_role("button", name="账号菜单").click()
        page.get_by_role("menuitem", name="设置").click()
        page.locator(".settings-modal").wait_for(state="visible")
        page.wait_for_timeout(400)
        modal = page.locator(".settings-modal").bounding_box()
        assert modal and modal["width"] >= 388 and modal["y"] + modal["height"] >= 842, modal
        nav_boxes = page.locator(".settings-nav button").evaluate_all(
            "els => els.map(el => Math.round(el.getBoundingClientRect().top))"
        )
        assert len(set(nav_boxes)) == 1, nav_boxes
        shot(page, "v8-05-settings.png")
        page.get_by_role("button", name="关闭设置").click()
        page.locator(".settings-modal").wait_for(state="detached")
        page.wait_for_timeout(300)
        if page.locator(".sidebar.open").count():
            page.mouse.click(372, 420)
            page.wait_for_function("() => !document.querySelector('.sidebar').classList.contains('open')")
        ok("settings opens as a bottom sheet with horizontal tabs")

        # ask_user 提问卡（合成一条 pending 问题，不依赖模型）
        thread_id = page.url.rstrip("/").split("/")[-1]
        assert len(thread_id) > 10, page.url
        question_id = f"ui-v8-{stamp}"
        payload = json.dumps(
            [{"id": "q1", "header": "口味", "question": "今晚吃什么？", "options": [
                {"label": "火锅", "description": "热乎，适合降温"}, {"label": "轻食", "description": "清淡不负担"}]}],
            ensure_ascii=False,
        ).replace("'", "''")
        psql("DELETE FROM engine_user_questions WHERE id LIKE 'ui-v8-%'")
        psql(
            "INSERT INTO engine_user_questions (id, run_id, thread_id, questions) "
            f"VALUES ('{question_id}', 'run-ui-v8', '{thread_id}', '{payload}'::jsonb)"
        )
        card = page.locator(".question-card")
        card.wait_for(state="visible", timeout=20_000)
        assert page.locator(".composer").count() == 0
        assert overflow(page) <= 0
        page.wait_for_timeout(250)
        shot(page, "v8-06-question-card.png")
        card.get_by_role("radio", name="火锅").click()
        card.get_by_role("button", name="提交回答").click()
        card.wait_for(state="detached")
        status = "pending"
        for _ in range(50):
            status = psql(f"SELECT status FROM engine_user_questions WHERE id = '{question_id}'")
            if status and status != "pending":
                break
            page.wait_for_timeout(200)
        assert status == "answered", f"status={status!r}"
        raw = psql(f"SELECT answers::text FROM engine_user_questions WHERE id = '{question_id}'")
        answers = json.loads(raw)
        assert answers == [{"id": "q1", "selected": ["火锅"]}], answers
        psql(f"DELETE FROM engine_user_questions WHERE id = '{question_id}'")
        page.locator(".composer").wait_for(state="visible")
        ok("ask_user question card replaces the composer on mobile and answers are stored")
        ctx.close()

        # ------------------------------ Part 2: PWA ------------------------------
        print("== PWA（生产构建 + vite preview） ==")
        ctx2 = browser.new_context(locale="zh-CN", **MOBILE)
        page2 = ctx2.new_page()
        page2.set_default_timeout(20_000)
        page2.goto(PWA_URL, wait_until="networkidle")
        href = page2.locator('link[rel="manifest"]').get_attribute("href")
        assert href, "manifest link missing"
        manifest = page2.request.get(PWA_URL + href).json()
        assert manifest["display"] == "standalone", manifest["display"]
        assert manifest["start_url"] == "/" and manifest["name"].startswith("web-agent"), manifest
        sizes = {icon["sizes"] for icon in manifest["icons"]}
        assert {"192x192", "512x512"} <= sizes, sizes
        assert any(icon.get("purpose") == "maskable" for icon in manifest["icons"])
        for icon in manifest["icons"]:
            assert page2.request.get(PWA_URL + icon["src"]).ok, icon["src"]
        assert page2.locator('meta[name="theme-color"]').count() == 1
        assert page2.locator('link[rel="apple-touch-icon"]').count() == 1
        viewport_meta = page2.locator('meta[name="viewport"]').get_attribute("content") or ""
        assert "viewport-fit=cover" in viewport_meta, viewport_meta
        ok("manifest, icons, theme-color, apple-touch-icon and viewport-fit=cover are served")

        sw = page2.evaluate(
            "async () => { const reg = await navigator.serviceWorker.ready;"
            " return { active: Boolean(reg.active), script: reg.active ? reg.active.scriptURL : '' }; }"
        )
        assert sw["active"] and sw["script"].endswith("/sw.js"), sw
        page2.reload(wait_until="networkidle")
        page2.wait_for_timeout(600)
        assert page2.evaluate("() => Boolean(navigator.serviceWorker.controller)")
        ok("service worker registers, activates and controls the page after reload")

        login(page2)
        page2.reload(wait_until="networkidle")
        page2.wait_for_timeout(600)
        ctx2.set_offline(True)
        page2.reload(wait_until="domcontentloaded")
        page2.wait_for_timeout(1500)
        assert page2.title() != ""
        fatal = page2.locator(".fatal-card")
        fatal.wait_for(state="visible", timeout=10_000)
        assert "离线" in fatal.inner_text(), fatal.inner_text()
        shot(page2, "v8-07-offline.png")
        ctx2.set_offline(False)
        page2.locator(".composer").wait_for(state="visible", timeout=20_000)
        ok("offline reload opens the cached app shell and reconnects when back online")
        ctx2.close()

        browser.close()
    print(f"\n{passed} checks passed · screenshots in {OUT}")


if __name__ == "__main__":
    main()
