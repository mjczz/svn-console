from playwright.sync_api import sync_playwright
import json

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless=True)
    page = browser.new_page(viewport={'width': 1512, 'height': 1000}, device_scale_factor=1)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto('http://127.0.0.1:4173/')
    page.get_by_role('button', name='release_1.2.1', exact=False).wait_for(timeout=120000)
    page.screenshot(path='/tmp/svn-console-desktop.png', full_page=True)
    page.get_by_role('searchbox', name='搜索分支').fill('release_1.2')
    assert page.locator('.branch-row').count() == 2
    page.get_by_role('searchbox', name='搜索分支').fill('')
    page.get_by_role('button', name='最近修订差异', exact=True).click()
    page.locator('#diff-status').filter(has_text='只读差异').wait_for(timeout=120000)
    page.get_by_role('button', name='关闭', exact=True).click()
    page.get_by_role('button', name='＋ 创建分支 / 标签').click()
    assert page.locator('dialog').is_visible()
    page.locator('input[name="target"]').fill('branches/browser-smoke-never-created')
    page.locator('textarea[name="message"]').fill('This form is cancelled, not executed')
    page.get_by_role('button', name='继续确认', exact=True).click()
    page.get_by_role('button', name='确认创建分支 / 标签').wait_for()
    assert page.get_by_role('button', name='确认创建分支 / 标签').is_visible()
    page.get_by_role('button', name='取消', exact=True).click()
    page.locator('[data-nav="logs"]').click()
    page.locator('.log-entry').first.wait_for(timeout=120000)
    page.locator('[data-nav="workspace"]').click()
    page.locator('.status-table, .clean-symbol').first.wait_for(timeout=120000)
    page.screenshot(path='/tmp/svn-console-workspace.png', full_page=True)
    page.locator('[data-nav="history"]').click()
    page.get_by_text('当前会话尚无操作记录').wait_for()
    assert page.get_by_text('当前会话尚无操作记录').is_visible()
    page.locator('[data-nav="branches"]').click()
    page.get_by_role('heading', name='分支管理', exact=True).wait_for()
    page.set_viewport_size({'width': 390, 'height': 844})
    page.screenshot(path='/tmp/svn-console-mobile.png', full_page=True)
    overflow = page.evaluate('document.documentElement.scrollWidth > innerWidth')
    assert not overflow, 'Mobile page overflows viewport'
    print(json.dumps({'pageErrors': errors, 'mobileOverflow': overflow, 'search': 'passed', 'createConfirmCancel': 'passed', 'logs': 'passed', 'workspace': 'passed', 'history': 'passed'}, ensure_ascii=False))
    assert not errors
    browser.close()
