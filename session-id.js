const STATUS_KEY = "session-id"

export default function (pi) {
  pi.on("session_start", (_event, ctx) => {
    ctx.ui.setStatus(STATUS_KEY, ctx.sessionManager.getSessionId())
  })
}
