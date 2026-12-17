from playwright.sync_api import sync_playwright, expect
import json

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless=True)
    page = browser.new_page(viewport={'width': 1280, 'height': 960})
    errors, operations = [], []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.on('request', lambda request: operations.append(request.url) if request.method == 'POST' else None)
    page.goto('http://127.0.0.1:4173/')
    selector = page.get_by_role('combobox', name='选择管理项目')
    expect(selector).to_be_enabled(timeout=120000)
    selector.select_option(label='svn-utopia')
    expect(selector).to_be_enabled(timeout=120000)
    page.locator('[data-nav="workspace"]').click()
    page.get_by_role('button', name='清理旧基线缓存', exact=True).click()
    dialog = page.locator('dialog')
    expect(dialog).to_contain_text('/Users/ccc/work/qz/svn-utopia')
    expect(dialog).to_contain_text('svn cleanup --vacuum-pristines')
    expect(dialog).to_contain_text('请先停止其他正在使用此工作副本的 SVN 操作')
    expect(page.get_by_role('button', name='确认清理旧基线缓存', exact=True)).to_be_visible()
    page.get_by_role('button', name='取消', exact=True).click()
    expect(dialog).not_to_be_visible()
    page.get_by_role('button', name='清理工作副本锁', exact=True).click()
    expect(dialog).to_contain_text('清理锁不会回收旧基线缓存')
    page.keyboard.press('Escape')
    expect(dialog).not_to_be_visible()
    for width in [1280, 1024, 850, 390]:
        page.set_viewport_size({'width': width, 'height': 900})
        assert not page.evaluate('document.documentElement.scrollWidth > innerWidth'), width
    page.screenshot(path='/tmp/svn-console-vacuum-mobile.png', full_page=True)
    assert not errors, errors
    assert not operations, operations
    print(json.dumps({'vacuumConfirmation': 'passed', 'lockCleanupDistinct': 'passed', 'cancelAndEscape': 'passed', 'responsiveWidths': [1280, 1024, 850, 390], 'realWriteRequests': operations, 'pageErrors': errors}))
    browser.close()
