/*
 * This file is part of the Dash-To-Panel extension for Gnome 3
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 2 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

import Gio from 'gi://Gio'

import * as Main from 'resource:///org/gnome/shell/ui/main.js'
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js'
import { EventEmitter } from 'resource:///org/gnome/shell/misc/signals.js'

import { tracker } from './extension.js'
import * as Utils from './utils.js'

const knownIdMappings = {
  'org.gnome.Evolution': [/^org\.gnome\.[eE]volution([.-].+)?$/g],
}

export const NotificationsMonitor = class extends EventEmitter {
  constructor() {
    super()

    this._state = {}
    // App id and signal label of each message tray source. An app can have
    // several sources, such as one for each window demanding attention.
    this._traySources = new Map()
    this._signalsHandler = new Utils.GlobalSignalsHandler()

    // pretty much useless, but might as well keep it for now
    this._launcherEntryId = Gio.DBus.session.signal_subscribe(
      null, // sender
      'com.canonical.Unity.LauncherEntry', // iface
      'Update', // member
      null, // path
      null, // arg0
      Gio.DBusSignalFlags.NONE,
      (
        connection,
        senderName,
        objectPath,
        interfaceName,
        signalName,
        parameters,
      ) => this._handleLauncherUpdate(senderName, parameters),
    )

    this._signalsHandler.add([
      tracker,
      'notify::focus-app',
      () => {
        let appId = tracker.focus_app?.id

        // reset notifications from message tray on app focus
        if (tracker.focus_app && this._state[appId])
          this._updateState(tracker.focus_app.id, this._getDefaultState(), true)
      },
    ])
    this._acquireUnityDBus()

    this._checkNotifications()
  }

  destroy() {
    if (this._launcherEntryId)
      Gio.DBus.session.signal_unsubscribe(this._launcherEntryId)

    this._releaseUnityDBus()
    this._signalsHandler.destroy()
    this._traySources.clear()
  }

  _getStateId(appId, ignoreMapping) {
    // depending of the notification source, some app id end
    // with ".desktop" and some don't ¯\_(ツ)_/¯
    appId = appId.replace('.desktop', '')

    // some app have different source app id, deamon and such,
    // but it maps to a desktop app so match those here
    if (!ignoreMapping && !knownIdMappings[appId])
      appId =
        Object.keys(knownIdMappings).find((k) =>
          knownIdMappings[k].some((regex) => appId.match(regex)),
        ) || appId

    return `${appId}.desktop`
  }

  _updateState(appId, state, ignoreMapping) {
    appId = this._getStateId(appId, ignoreMapping)
    this._state[appId] = this._state[appId] || this._getDefaultState()

    if (this._mergeState(appId, state)) this.emit(`update-${appId}`)
  }

  _getDefaultState() {
    return {
      count: 0, // Unity
      unityUrgent: false, // Unity
      trayCount: 0, // MessageTray
      trayUrgent: false, // MessageTray
      urgent: false, // Unity add MessageTray combined
      total: 0, // Unity add MessageTray combined
    }
  }

  getState(app) {
    return this._state[app.id]
  }

  _mergeState(appId, state) {
    let currenState = JSON.stringify(this._state[appId])

    this._state[appId] = Object.assign(this._state[appId], state)

    if (tracker.focus_app?.id == appId) {
      this._state[appId].count = 0
      this._state[appId].trayCount = 0
    }

    this._state[appId].urgent =
      this._state[appId].unityUrgent ||
      (this._state[appId].trayUrgent && this._state[appId].trayCount) ||
      false

    this._state[appId].total =
      ((this._state[appId]['count-visible'] || 0) &&
        (this._state[appId].count || 0)) ||
      this._state[appId].trayCount ||
      0

    return currenState != JSON.stringify(this._state[appId])
  }

  _acquireUnityDBus() {
    if (!this._unityBusId) {
      this._unityBusId = Gio.DBus.session.own_name(
        'com.canonical.Unity',
        Gio.BusNameOwnerFlags.ALLOW_REPLACEMENT,
        null,
        null,
      )
    }
  }

  _releaseUnityDBus() {
    if (this._unityBusId) {
      Gio.DBus.session.unown_name(this._unityBusId)
      this._unityBusId = 0
    }
  }

  _handleLauncherUpdate(senderName, parameters) {
    if (!senderName || !parameters) return

    let [appUri, properties] = parameters.deep_unpack()
    let appId = appUri.replace(/(^\w+:|^)\/\//, '')
    let updates = {}

    // https://wiki.ubuntu.com/Unity/LauncherAPI#Low_level_DBus_API:_com.canonical.Unity.LauncherEntry
    for (let property in properties)
      updates[property] = properties[property].unpack()

    // The merged state computes urgent from both sources.
    if ('urgent' in updates) {
      updates.unityUrgent = updates.urgent
      delete updates.urgent
    }

    this._updateState(appId, updates)
  }

  _checkNotifications() {
    let getSourceId = (source) =>
      source?._appId ||
      source?.app?.id ||
      (source?.policy instanceof MessageTray.NotificationApplicationPolicy &&
        source.policy.id)
    let updateTray = (appId) => {
      let stateId = this._getStateId(appId)
      let sources = [...this._traySources]
        .filter(([, info]) => this._getStateId(info.appId) == stateId)
        .map(([source]) => source)

      this._updateState(appId, {
        // always source.unseenCount might be less annoying
        trayCount: sources.reduce((total, source) => total + source.count, 0),
        trayUrgent: sources.some((source) =>
          source.notifications.some(
            (n) =>
              n.urgency > MessageTray.Urgency.NORMAL ||
              source.constructor.name == 'WindowAttentionSource', // private type from gnome-shell
          ),
        ),
      })
    }
    let lastSourceId = 0
    let addSource = (tray, source) => {
      let appId = getSourceId(source)

      if (!appId || this._traySources.has(source)) return

      let label = `tray-source-${++lastSourceId}`

      this._traySources.set(source, { appId, label })
      this._signalsHandler.addWithLabel(label, [
        source,
        'notify::count',
        () => updateTray(appId),
      ])

      updateTray(appId)
    }

    this._signalsHandler.add(
      [Main.messageTray, 'source-added', addSource],
      [
        Main.messageTray,
        'source-removed',
        (tray, source) => {
          let info = this._traySources.get(source)

          if (!info) return

          this._traySources.delete(source)
          this._signalsHandler.removeWithLabel(info.label)
          updateTray(info.appId)
        },
      ],
    )

    Main.messageTray.getSources().forEach((s) => addSource(null, s))
  }
}
