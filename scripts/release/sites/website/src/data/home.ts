export const home = {
  "zh": {
    "title": "Feronavi — 下一代协作，人 × Agent",
    "description": "为人和 Agent 设计的开源协作平台。团队实时协作，Agent 通过 MCP 参与执行，也可用 CLI 处理任务，项目知识随时可查、可引用。自主部署，数据由自己掌握。",
    "source": "AGPL-3.0 · 自托管",
    "previewTabs": [
      "工作台",
      "项目看板",
      "知识助手"
    ],
    "previewAlts": [
      "Feronavi 工作台，包含今日关注、项目进展与个人待办",
      "Feronavi 项目看板，按工作流状态组织任务",
      "Feronavi 知识助手，结合项目文档回答问题"
    ],
    "real": "产品界面 · 示例数据",
    "previewEnglishNote": "",
    "agentLink": "查看 MCP 接入方式",
    "agentClients": "支持 MCP 的 Agent 客户端，例如",
    "knowledgePoints": [
      [
        "引用项目文档",
        "打开引用查看原文。"
      ],
      [
        "修改前确认",
        "核对操作建议或完整写入计划。"
      ],
      [
        "跨项目检索",
        "只检索当前账号可访问的项目。"
      ]
    ],
    "knowledgeLink": "查看知识助手文档",
    "capabilities": [
      [
        "工作项与视图",
        "跟踪需求正文版本与变更影响，拆分任务并记录进展。"
      ],
      [
        "迭代与版本",
        "安排迭代与里程碑，核对测试结果和发布证据。"
      ],
      [
        "实时文档协作",
        "多人同时编辑，离线恢复后同步，查看历史版本或回滚。"
      ],
      [
        "正式测试与复测",
        "固定用例版本执行测试，关联失败缺陷并保留复测记录。"
      ],
      [
        "权限与组织",
        "按角色和项目范围分配权限，接入已有身份系统。"
      ],
      [
        "洞察与项目集",
        "查看个人待办、团队进度和多个项目的交付安排。"
      ]
    ],
    "controlItems": [
      [
        "AGPL-3.0",
        "源码开放"
      ],
      [
        "Docker Compose",
        "自主部署"
      ],
      [
        "MCP + OpenAPI",
        "开放接入"
      ]
    ],
    "setupNote": "确认 0.5.0 安装附件已发布，解包后运行右侧命令。适用 Linux amd64 空目录，安装主机无需 Node.js。",
    "setupLink": "查看安装步骤",
    "faqTitle": "常见问题",
    "faqs": [
      [
        "Feronavi 适合谁？",
        "需要管理需求、任务、计划和文档的团队。使用 Agent 的开发者还可以通过 MCP 查询项目、整理迭代进展或更新工作项。"
      ],
      [
        "必须使用 AI 或 Agent 吗？",
        "不需要。项目管理、文档、迭代和工作流可以独立使用。使用知识助手时再配置模型，外部 Agent 则通过 MCP 接入。"
      ],
      [
        "可以接入哪些 Agent 客户端？",
        "支持 MCP 的客户端，例如 Codex、Claude Desktop、Cursor 和 VS Code，可用 Streamable HTTP 或 stdio 桥接。终端和脚本可以使用独立 CLI，它复用 MCP 的 Code 模式。"
      ],
      [
        "项目数据存在哪里？",
        "数据库、附件和配置保存在自行部署的环境中。启用外部模型后，相关问题和检索内容会按所用功能发送给模型供应商。"
      ],
      [
        "可以多人编辑、离线继续写吗？",
        "可以同时编辑项目文档，正文修改会自动合并。首次打开需要联网；已加载的正文可在短时断网期间继续编辑，恢复连接后同步。关闭页面后的恢复依赖当前浏览器的本地存储。"
      ]
    ],
    "release": "v0.5.0 · 首次任务与完整文件导入"
  },
  "en": {
    "title": "Feronavi — Your team, expanded. Human × Agent.",
    "description": "An open-source workspace for people and agents. Collaborate live, connect agents through MCP, use the CLI, and search project knowledge. Self-host with data under your control.",
    "source": "AGPL-3.0 · Self-hosted",
    "previewTabs": [
      "Workspace",
      "Project board",
      "Knowledge assistant"
    ],
    "previewAlts": [
      "Feronavi workspace with daily priorities, project progress, and personal tasks",
      "Feronavi project board organized by workflow status",
      "Feronavi knowledge assistant answering questions with project context"
    ],
    "real": "Product interface · Sample data",
    "previewEnglishNote": "Screenshots show the Chinese interface. The product also supports English.",
    "agentLink": "Read the MCP setup guide",
    "agentClients": "MCP-compatible agent clients, including",
    "knowledgePoints": [
      [
        "Document citations",
        "Open citations to read the source."
      ],
      [
        "Confirm changes",
        "Review proposed changes or the full write plan."
      ],
      [
        "Cross-project search",
        "Search projects your account can access."
      ]
    ],
    "knowledgeLink": "Read the assistant guide",
    "capabilities": [
      [
        "Work items and views",
        "Track requirement revisions and change impact, split tasks, and record progress."
      ],
      [
        "Iterations and releases",
        "Plan iterations and milestones, then verify tests and release evidence."
      ],
      [
        "Live document collaboration",
        "Edit together, recover offline changes, and review or restore previous versions."
      ],
      [
        "Testing and retesting",
        "Run versioned test cases, link failed runs to defects, and retain retest history."
      ],
      [
        "Permissions and identity",
        "Assign roles and project access, and connect your identity provider."
      ],
      [
        "Insights and portfolios",
        "Review personal tasks, team progress, and delivery schedules across projects."
      ]
    ],
    "controlItems": [
      [
        "AGPL-3.0",
        "Open source"
      ],
      [
        "Docker Compose",
        "Self-hosted"
      ],
      [
        "MCP + OpenAPI",
        "Open interfaces"
      ]
    ],
    "setupNote": "Confirm the 0.5.0 installer archive is published, extract it, then run these commands. Requires an empty Linux amd64 directory; no Node.js on the host.",
    "setupLink": "Read the installation steps",
    "faqTitle": "Common questions",
    "faqs": [
      [
        "Who is Feronavi for?",
        "Teams managing requirements, tasks, plans, and documents. Developers using agents can also query projects, summarize iterations, and update work items through MCP."
      ],
      [
        "Do I have to use AI or agents?",
        "No. Project management, documents, iterations, and workflows work on their own. Configure a model to use the assistant, or connect an external agent through MCP."
      ],
      [
        "Which agent clients can connect?",
        "MCP clients such as Codex, Claude Desktop, Cursor, and VS Code can use Streamable HTTP or the stdio bridge. For terminals and scripts, the standalone CLI uses MCP’s Code mode."
      ],
      [
        "Where does project data live?",
        "The database, files, and configuration stay in your deployment. When you enable an external model, the relevant questions and retrieved content are sent to that provider according to the features in use."
      ],
      [
        "Can we edit together and keep writing offline?",
        "Yes. Document edits merge automatically. Open a document online first, then keep editing its loaded body during a brief disconnection. Changes sync after reconnecting; recovery after closing the page depends on local browser storage."
      ]
    ],
    "release": "v0.5.0 · First tasks and complete file mapping"
  }
};
