/**
 * The part of idb's companion protocol afk's own server speaks (AFK-611):
 * `describe`, for a device's size in points, and `hid`, for the taps,
 * swipes, text and Home a user sends from a session's screen. Trimmed from
 * facebook/idb's `proto/idb.proto` (MIT, Copyright (c) Meta Platforms, Inc.
 * and affiliates) and kept in protobufjs's JSON form, since the release
 * ships `.next/standalone` and no `.proto` beside it. The field numbers are
 * idb's, so the wire is theirs; the names are camelCased, as protobufjs
 * writes them.
 */
export const IDB_PROTO =
{
  "nested": {
    "idb": {
      "nested": {
        "CompanionService": {
          "methods": {
            "describe": {
              "requestType": "TargetDescriptionRequest",
              "responseType": "TargetDescriptionResponse"
            },
            "hid": {
              "requestType": "HIDEvent",
              "requestStream": true,
              "responseType": "HIDResponse"
            }
          }
        },
        "Point": {
          "fields": {
            "x": { "type": "double", "id": 1 },
            "y": { "type": "double", "id": 2 }
          }
        },
        "TargetDescriptionRequest": {
          "fields": { "fetchDiagnostics": { "type": "bool", "id": 1 } }
        },
        "TargetDescriptionResponse": {
          "fields": {
            "targetDescription": { "type": "TargetDescription", "id": 1 }
          }
        },
        "ScreenDimensions": {
          "fields": {
            "width": { "type": "uint64", "id": 1 },
            "height": { "type": "uint64", "id": 2 },
            "density": { "type": "double", "id": 3 },
            "widthPoints": { "type": "uint64", "id": 4 },
            "heightPoints": { "type": "uint64", "id": 5 }
          }
        },
        "TargetDescription": {
          "fields": {
            "udid": { "type": "string", "id": 1 },
            "name": { "type": "string", "id": 2 },
            "screenDimensions": { "type": "ScreenDimensions", "id": 3 },
            "state": { "type": "string", "id": 4 },
            "targetType": { "type": "string", "id": 5 },
            "osVersion": { "type": "string", "id": 6 }
          }
        },
        "HIDEvent": {
          "oneofs": { "event": { "oneof": ["press", "swipe", "delay"] } },
          "fields": {
            "press": { "type": "HIDPress", "id": 1 },
            "swipe": { "type": "HIDSwipe", "id": 2 },
            "delay": { "type": "HIDDelay", "id": 3 }
          },
          "nested": {
            "HIDDirection": { "values": { "DOWN": 0, "UP": 1 } },
            "HIDTouch": { "fields": { "point": { "type": "Point", "id": 1 } } },
            "HIDButtonType": {
              "values": {
                "APPLE_PAY": 0,
                "HOME": 1,
                "LOCK": 2,
                "SIDE_BUTTON": 3,
                "SIRI": 4
              }
            },
            "HIDButton": {
              "fields": { "button": { "type": "HIDButtonType", "id": 1 } }
            },
            "HIDKey": {
              "fields": { "keycode": { "type": "uint64", "id": 1 } }
            },
            "HIDPressAction": {
              "oneofs": { "action": { "oneof": ["touch", "button", "key"] } },
              "fields": {
                "touch": { "type": "HIDTouch", "id": 1 },
                "button": { "type": "HIDButton", "id": 2 },
                "key": { "type": "HIDKey", "id": 3 }
              }
            },
            "HIDPress": {
              "fields": {
                "action": { "type": "HIDPressAction", "id": 1 },
                "direction": { "type": "HIDDirection", "id": 2 }
              }
            },
            "HIDSwipe": {
              "fields": {
                "start": { "type": "Point", "id": 1 },
                "end": { "type": "Point", "id": 2 },
                "delta": { "type": "double", "id": 5 },
                "duration": { "type": "double", "id": 6 }
              }
            },
            "HIDDelay": {
              "fields": { "duration": { "type": "double", "id": 1 } }
            }
          }
        },
        "HIDResponse": { "fields": {} }
      }
    }
  }
} as const;
