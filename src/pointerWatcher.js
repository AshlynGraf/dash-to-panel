import GLib from 'gi://GLib'
import * as Config from 'resource:///org/gnome/shell/misc/config.js'

let watcher

export function getPointerWatcher() {
  if (Config.PACKAGE_VERSION < '51')
    return new Promise((resolve) => {
      if (watcher) resolve(watcher)
      else
        import('resource:///org/gnome/shell/ui/pointerWatcher.js').then(
          (pw) => {
            watcher = pw.getPointerWatcher()
            resolve(watcher)
          },
        )
    })
  else {
    return new Promise((resolve) => {
      watcher = watcher || {
        currentId: 0,
        watches: {},
        positionInvalidateId: 0,
        addWatch: function (delay, cb) {
          let cursorTracker = global.backend.get_cursor_tracker()
          let id = ++this.currentId
          let sample = (w) => {
            const [coords] = cursorTracker.get_pointer()

            w.ts = Date.now()
            w.cb(coords.x, coords.y)
          }

          if (!this.positionInvalidateId)
            this.positionInvalidateId = cursorTracker.connect(
              'position-invalidated',
              () => {
                let now = Date.now()

                Object.values(this.watches).forEach((w) => {
                  if (w.timeoutId) return

                  let wait = w.ts + w.delay - now

                  if (wait < 0) sample(w)
                  // Nothing is sent once the pointer stops, so check its last
                  // position when the delay is over.
                  else
                    w.timeoutId = GLib.timeout_add(
                      GLib.PRIORITY_DEFAULT,
                      wait + 1,
                      () => {
                        w.timeoutId = 0
                        sample(w)

                        return GLib.SOURCE_REMOVE
                      },
                    )
                })
              },
            )

          this.watches[id] = { ts: Date.now(), delay, cb, timeoutId: 0 }

          return id
        },
        _removeWatch: function (id) {
          if (this.watches[id]?.timeoutId)
            GLib.source_remove(this.watches[id].timeoutId)

          delete this.watches[id]

          if (this.positionInvalidateId && !Object.keys(this.watches).length) {
            global.backend
              .get_cursor_tracker()
              .disconnect(this.positionInvalidateId)
            this.positionInvalidateId = 0
          }
        },
      }

      resolve(watcher)
    })
  }
}
