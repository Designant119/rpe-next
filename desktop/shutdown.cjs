// 退出的收尾顺序。窗口还在就只关窗（设置落盘在窗口的 close 事件里，用户这时还能取消退出）；窗口关掉后才等 release()
// 把各服务收拾干净——关谱面库和大谱预览、杀掉 NoteForge 的 Python 并删它的临时目录——再真正退出。
// 不等的话进程在清理完成前就没了，临时目录会留在 tmpdir() 里，只能等下次启动清扫。
// started：谱面库是否已打开；release 必须返回 promise（async 函数），它的 reject 会被记下，不影响退出。
function installShutdown({ app, window, started, release }) {
  const state = { closing: false };
  app.on('before-quit', event => {
    // 谱面库还没打开（启动中，或用户在报错框里选了退出）：没有要收拾的，直接退。
    if (!started() || state.closing) return;
    event.preventDefault();
    const win = window();
    if (win && !win.isDestroyed()) { win.close(); return; }
    state.closing = true;
    release().catch(console.error).finally(() => app.quit());
  });
  app.on('window-all-closed', () => app.quit());
  return state;
}

module.exports = { installShutdown };
