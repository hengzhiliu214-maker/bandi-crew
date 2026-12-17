// GENERATED FROM model-catalog.json — DO NOT EDIT MANUALLY v1 sha256:ecd88dd83c48a16e299afaeb8618686b0996631d6502c63aa8f09c80eea2daf1
export const policy = {
  "retiredPolicy": {
    "ids": [
      "gpt-6-astra",
      "gpt-5.6-luna",
      "gpt-5.6-terra",
      "gpt-5.6-sol",
      "gpt-5.5",
      "gpt-5.4",
      "gpt-5.4-mini",
      "gpt-5.4-nano",
      "gpt-5.3-codex",
      "gpt-5.2",
      "gpt-5.2-codex",
      "gpt-5.1",
      "gpt-5",
      "gpt-4o",
      "gpt-4.1",
      "claude-opus-4-6",
      "claude-opus-4-7",
      "claude-opus-4-8",
      "claude-sonnet-4-6",
      "claude-opus-5",
      "claude-sonnet-5",
      "claude-fable-5",
      "claude-haiku-4-5",
      "deepseek-v4-flash",
      "deepseek-v4-pro",
      "deepseek-v3-2-volc",
      "deepseek-v3.2",
      "glm-4.7",
      "glm-5",
      "glm-5.0",
      "glm-5.0-turbo",
      "glm-5-turbo",
      "glm-5v-turbo",
      "glm-5.1",
      "glm-5.2",
      "glm-5.3",
      "glm-5.3-flash",
      "minimax-m2.7",
      "minimax-m3",
      "minimax-m3-pay",
      "kimi-k2.5",
      "kimi-k2.8-preview",
      "kimi-k3",
      "kimi-k3-2"
    ],
    "message": "该模型已从可选列表移除（早于 2026-09-15），请重新选择模型并保存。"
  },
  "antigravity": {
    "ids": [
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-4-hydrogen",
      "gemini-pro-orchestrator-neon",
      "gemini-pro-orchestrator",
      "gemini-pro-orchestrator-argon",
      "claude-opus-5-5",
      "claude-sonnet-5-5"
    ],
    "message": "请选择 Antigravity 当前会话提供的 Gemini 4、Orchestrator 或 Claude 5.5 模型。"
  },
  "exceptions": {
    "codebuddy": {
      "deny": [
        "kimi-k3.1-pro",
        "kimi-k3.1-pro-highspeed"
      ],
      "message": "CodeBuddy 不使用 Kimi K3.1 Pro，请重新选择模型并保存。"
    },
    "claude-code": {
      "deny": [
        "opus[1m]"
      ],
      "message": "旧版 Claude 选项 opus[1m] 已变更，请确认新版上下文能力后重新选择模型并保存。"
    }
  },
  "dshDefault": [
    "workbuddy-cn",
    "deepseek-v4.1-flash"
  ],
  "quotaPools": {
    "codex": {
      "coveredBy": [
        "codex"
      ],
      "requires": "codexCliLogin",
      "title": "Codex",
      "groups": [
        "Codex"
      ],
      "windows": [
        "weekly"
      ]
    },
    "antigravity": {
      "coveredBy": [
        "antigravity"
      ],
      "requires": "agyCliLogin",
      "title": "Antigravity",
      "groups": [
        "Gemini",
        "Claude / GPT"
      ],
      "windows": [
        "5h",
        "weekly"
      ]
    },
    "tencent": {
      "coveredBy": [
        "workbuddy",
        "codebuddy",
        "dsh/workbuddy-cn"
      ],
      "requires": "dshWorkBuddySession",
      "title": "腾讯积分",
      "subtitle": "WorkBuddy · CodeBuddy · dsh 共用",
      "unit": "积分"
    },
    "deepseekApi": {
      "coveredBy": [
        "dsh/deepseek-official"
      ],
      "requires": "dshDeepSeekApi",
      "card": "deepseek",
      "label": "API Key",
      "unit": "CNY"
    },
    "deepseekAccount": {
      "coveredBy": [
        "dsh/deepseek-account"
      ],
      "requires": "dshDeepSeekAccount",
      "card": "deepseek",
      "label": "登录账号",
      "unit": "CNY",
      "bonusLabel": "赠金"
    }
  },
  "quotaCopy": {
    "deepseek": {
      "title": "DeepSeek",
      "subtitle": "分列，不合计",
      "aggregate": false
    },
    "windows": {
      "5h": "5 小时",
      "weekly": "周额度"
    },
    "status": {
      "ok": "",
      "unauthorized": "需登录",
      "unconfigured": "未配置",
      "error": "查询失败"
    },
    "offline": "刷新失败",
    "stalePrefix": "陈旧 · "
  }
} as const;
