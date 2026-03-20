import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

// --- Конфигурация ---
const VNDB_API_URL = 'https://api.vndb.org/kana';
const VNDB_USER_AGENT = 'VNDB-MCP-Server/1.0.0';

// Получаем токен из переменных окружения (передаётся из mcp.json)
const VNDB_TOKEN = process.env.VNDB_TOKEN;

// Предопределённые метки VNDB
const LABELS = {
  NO_LABEL: 0,
  PLAYING: 1,      // В процессе
  FINISHED: 2,     // Завершено
  STALLED: 3,      // Приостановлено
  DROPPED: 4,      // Брошено
  VOTED: 7         // С оценкой
};

// --- HTTP утилиты ---
async function vndbRequest(endpoint, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': VNDB_USER_AGENT,
  };

  // Добавляем токен авторизации если есть
  if (VNDB_TOKEN) {
    headers['Authorization'] = `Token ${VNDB_TOKEN}`;
  }

  const url = `${VNDB_API_URL}${endpoint}`;
  
  const response = await fetch(url, {
    ...options,
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });

  if (!response.ok) {
    const errorText = await response.text();
    
    // Специальная обработка ошибки авторизации
    if (response.status === 401) {
      throw new Error(
        `VNDB API error (401): Unauthorized.\n\n` +
        `Возможные причины:\n` +
        `1. Токен не имеет разрешения "listwrite"\n` +
        `2. Токен истёк или отозван\n\n` +
        `Как исправить:\n` +
        `1. Откройте https://vndb.org/u/tokens\n` +
        `2. Создайте новый токен с разрешениями "listread" И "listwrite"\n` +
        `3. Обновите токен в mcp.json`
      );
    }
    
    throw new Error(`VNDB API error (${response.status}): ${errorText}`);
  }

  // Пустой ответ (например, при DELETE)
  if (response.status === 204) {
    return null;
  }

  return response.json();
}

// --- Поиск ВН по названию ---
async function searchVn(query) {
  console.log(`[VNDB] Поиск ВН: "${query}"`);
  
  // Проверяем, не является ли запрос ID (v123 или просто 123)
  const idMatch = query.match(/^v?(\d+)$/i);
  if (idMatch) {
    const vnId = `v${idMatch[1]}`;
    console.log(`[VNDB] Прямой запрос по ID: ${vnId}`);
    try {
      const result = await vndbRequest('/vn', {
        method: 'POST',
        body: {
          filters: ['id', '=', vnId],
          fields: 'id,title,olang,languages,released,rating,image.url',
        },
      });
      if (result.results && result.results.length > 0) {
        return { success: true, data: result.results[0] };
      }
    } catch (error) {
      console.warn(`[VNDB] Ошибка поиска по ID: ${error.message}`);
    }
  }

  // Поиск по названию
  const result = await vndbRequest('/vn', {
    method: 'POST',
    body: {
      filters: ['search', '=', query],
      fields: 'id,title,olang,languages,released,rating,image.url',
      results: 10,
      sort: 'rating',
      reverse: true,
    },
  });

  if (result.results && result.results.length > 0) {
    return { success: true, data: result.results, query };
  }

  return { success: false, error: `Не найдено ВН по запросу "${query}"` };
}

// --- Получение информации о пользователе ---
async function getUserInfo() {
  if (!VNDB_TOKEN) {
    throw new Error('Токен VNDB не установлен. Укажите VNDB_TOKEN в переменных окружения.');
  }
  
  const result = await vndbRequest('/authinfo', { method: 'GET' });
  return result;
}

// --- Добавление/обновление ВН в списке ---
async function updateVnInList(vnId, updates) {
  console.log(`[VNDB] Обновление ВН ${vnId} в списке:`, updates);
  
  const result = await vndbRequest(`/ulist/${vnId}`, {
    method: 'PATCH',
    body: updates,
  });
  
  return result;
}

// --- Удаление ВН из списка ---
async function removeVnFromList(vnId) {
  console.log(`[VNDB] Удаление ВН ${vnId} из списка`);
  
  await vndbRequest(`/ulist/${vnId}`, {
    method: 'DELETE',
  });
  
  return { success: true };
}

// --- Получение списка ВН пользователя ---
async function getUserVnList(options = {}) {
  const { label, limit = 50, sort = 'lastmod', reverse = true } = options;
  
  const filters = [];
  if (label !== undefined) {
    filters.push(['label', '=', label]);
  }

  const body = {
    fields: 'id,vote,added,lastmod,started,finished,notes,labels,vn.title,vn.olang,vn.released',
    sort,
    reverse,
    results: limit,
  };

  if (filters.length > 0) {
    body.filters = filters.length === 1 ? filters[0] : ['and', ...filters];
  }

  const result = await vndbRequest('/ulist', {
    method: 'POST',
    body,
  });

  return result;
}

// --- Инициализация MCP Сервера ---
const server = new McpServer(
  {
    name: 'vndb-mcp-server',
    version: '1.0.0',
  },
  {
    instructions: 'MCP сервер для управления списком визуальных новелл на VNDB.org. ' +
      'Поддерживает поиск ВН по названию (включая русские названия), ' +
      'добавление в списки с различными статусами (Playing, Finished, etc.), ' +
      'установку оценок и заметок.',
  }
);

// --- Инструменты ---

/**
 * Поиск визуальной новеллы по названию или ID
 */
server.registerTool(
  'search_vn',
  {
    title: 'Поиск ВН',
    description: 'Ищет визуальную новеллу на VNDB по названию (поддерживает русские названия) или ID. Возвращает информацию о найденных ВН.',
    inputSchema: {
      query: z.string().describe('Название ВН (можно на русском) или ID (например, "v123" или "123")'),
    },
  },
  async ({ query }) => {
    try {
      const result = await searchVn(query);

      if (!result.success) {
        return {
          content: [
            { type: 'text', text: `❌ ${result.error}` },
          ],
          isError: true,
        };
      }

      const results = Array.isArray(result.data) ? result.data : [result.data];
      
      if (results.length === 0) {
        return {
          content: [
            { type: 'text', text: '❌ Ничего не найдено' },
          ],
          isError: true,
        };
      }

      // Форматируем результаты
      const formattedResults = results.map((vn, index) => {
        const langInfo = vn.languages?.length ? `Языки: ${vn.languages.join(', ')}` : '';
        const ratingInfo = vn.rating ? `Рейтинг: ${vn.rating / 10}` : '';
        const releasedInfo = vn.released ? `Год: ${vn.released.split('-')[0]}` : '';
        const imageUrl = vn.image?.url ? `\n![Обложка](${vn.image.url})` : '';

        return `**${index + 1}. ${vn.title}** (${vn.id})
${releasedInfo} | ${ratingInfo} | ${langInfo}
Оригинальный язык: ${vn.olang || 'не указан'}${imageUrl}`;
      }).join('\n\n');

      return {
        content: [
          { type: 'text', text: `📚 Найдено ВН: ${results.length}\n\n${formattedResults}` },
        ],
      };
    } catch (error) {
      console.error('[MCP] Ошибка поиска:', error);
      return {
        content: [
          { type: 'text', text: `❌ Ошибка поиска: ${error.message}` },
        ],
        isError: true,
      };
    }
  }
);

/**
 * Добавить ВН в список с указанным статусом
 */
server.registerTool(
  'add_vn_to_list',
  {
    title: 'Добавить ВН в список',
    description: 'Добавляет визуальную новеллу в список пользователя на VNDB с указанным статусом. ' +
      'Автоматически ищет ВН по названию (поддерживает русские названия), затем добавляет в список.',
    inputSchema: {
      vnName: z.string().describe('Название ВН (можно на русском) или ID (например, "v123" или "123")'),
      status: z.enum(['playing', 'finished', 'stalled', 'dropped', 'planning']).describe(
        'Статус: playing (в процессе), finished (завершено), stalled (приостановлено), dropped (брошено), planning (запланировано)'
      ),
      vote: z.number().min(1).max(10).optional().describe('Оценка от 1 до 10 (необязательно)'),
      notes: z.string().optional().describe('Заметки о ВН (необязательно)'),
    },
  },
  async ({ vnName, status, vote, notes }) => {
    if (!VNDB_TOKEN) {
      return {
        content: [
          { type: 'text', text: '❌ Ошибка: Токен VNDB не установлен. Укажите VNDB_TOKEN в переменных окружения.\n\n' +
            'Как получить токен:\n' +
            '1. Откройте https://vndb.org/u/tokens\n' +
            '2. Создайте новый токен с разрешениями listread и listwrite\n' +
            '3. Установите переменную окружения VNDB_TOKEN' },
        ],
        isError: true,
      };
    }

    try {
      // Шаг 1: Поиск ВН
      const searchResult = await searchVn(vnName);

      if (!searchResult.success) {
        return {
          content: [
            { type: 'text', text: `❌ ${searchResult.error}\n\nПроверьте название или попробуйте использовать ID (например, "v123").` },
          ],
          isError: true,
        };
      }

      // Если найдено несколько результатов, берём первый (наиболее релевантный)
      const vnList = Array.isArray(searchResult.data) ? searchResult.data : [searchResult.data];
      const vn = vnList[0];

      console.log(`[MCP] Найдена ВН: ${vn.title} (${vn.id})`);

      // Шаг 2: Определение метки статуса
      const labelMap = {
        playing: LABELS.PLAYING,
        finished: LABELS.FINISHED,
        stalled: LABELS.STALLED,
        dropped: LABELS.DROPPED,
        planning: undefined, // No label (не добавляем ничего)
      };
      const label = labelMap[status];

      // Шаг 3: Формирование обновления
      const updates = {};

      // Добавляем метку статуса (если не planning)
      if (label !== undefined) {
        updates.labels_set = [label];
      }

      // Устанавливаем оценку (VNDB использует шкалу 10-100)
      // Лейбл "Voted" (7) добавляется автоматически при установке оценки
      if (vote) {
        updates.vote = vote * 10;
      }

      if (notes) {
        updates.notes = notes;
      }

      // Устанавливаем даты в зависимости от статуса
      const today = new Date().toISOString().split('T')[0];
      if (status === 'finished') {
        updates.finished = today;
      } else if (status === 'playing') {
        updates.started = today;
      }

      // Шаг 4: Обновление списка
      await updateVnInList(vn.id, updates);

      const statusNames = {
        playing: '🎮 В процессе',
        finished: '✅ Завершено',
        stalled: '⏸️ Приостановлено',
        dropped: '❌ Брошено',
        planning: '📋 Запланировано',
      };

      const voteText = vote ? ` | Оценка: ${vote}/10` : '';
      const imageUrl = vn.image?.url ? `\n\n![${vn.title}](${vn.image.url})` : '';

      return {
        content: [
          { type: 'text', text: `✅ Добавлено в список: **${vn.title}** (${vn.id})\n\n` +
            `Статус: ${statusNames[status]}${voteText}\n` +
            `${notes ? `Заметки: ${notes}` : ''}${imageUrl}` },
        ],
      };
    } catch (error) {
      console.error('[MCP] Ошибка добавления в список:', error);
      return {
        content: [
          { type: 'text', text: `❌ Ошибка: ${error.message}` },
        ],
        isError: true,
      };
    }
  }
);

/**
 * Изменить статус ВН в списке
 */
server.registerTool(
  'update_vn_status',
  {
    title: 'Обновить статус ВН',
    description: 'Изменяет статус визуальной новеллы в списке пользователя. Например, переместить из "В процессе" в "Завершено".',
    inputSchema: {
      vnId: z.string().describe('ID визуальной новеллы (например, "v123")'),
      status: z.enum(['playing', 'finished', 'stalled', 'dropped', 'planning']).describe('Новый статус'),
      vote: z.number().min(1).max(10).optional().describe('Оценка от 1 до 10 (необязательно)'),
      notes: z.string().optional().describe('Заметки (перезаписывает существующие)'),
    },
  },
  async ({ vnId, status, vote, notes }) => {
    if (!VNDB_TOKEN) {
      return {
        content: [
          { type: 'text', text: '❌ Ошибка: Токен VNDB не установлен. Укажите VNDB_TOKEN в переменных окружения.' },
        ],
        isError: true,
      };
    }

    try {
      // Нормализация ID
      const normalizedId = vnId.startsWith('v') ? vnId : `v${vnId}`;

      const labelMap = {
        playing: LABELS.PLAYING,
        finished: LABELS.FINISHED,
        stalled: LABELS.STALLED,
        dropped: LABELS.DROPPED,
        planning: undefined, // No label (не добавляем ничего)
      };
      const label = labelMap[status];

      const updates = {};

      // Добавляем метку статуса (если не planning)
      if (label !== undefined) {
        updates.labels_set = [label];
      }

      // Устанавливаем оценку (VNDB использует шкалу 10-100)
      // Лейбл "Voted" (7) добавляется автоматически
      if (vote) {
        updates.vote = vote * 10;
      }

      if (notes !== undefined) {
        updates.notes = notes;
      }

      const today = new Date().toISOString().split('T')[0];
      if (status === 'finished') {
        updates.finished = today;
      } else if (status === 'playing') {
        updates.started = today;
      }

      await updateVnInList(normalizedId, updates);

      const statusNames = {
        playing: '🎮 В процессе',
        finished: '✅ Завершено',
        stalled: '⏸️ Приостановлено',
        dropped: '❌ Брошено',
        planning: '📋 Запланировано',
      };

      return {
        content: [
          { type: 'text', text: `✅ Обновлён статус для **${normalizedId}**\n\nСтатус: ${statusNames[status]}${vote ? ` | Оценка: ${vote}/10` : ''}` },
        ],
      };
    } catch (error) {
      console.error('[MCP] Ошибка обновления статуса:', error);
      return {
        content: [
          { type: 'text', text: `❌ Ошибка: ${error.message}` },
        ],
        isError: true,
      };
    }
  }
);

/**
 * Удалить ВН из списка
 */
server.registerTool(
  'remove_vn_from_list',
  {
    title: 'Удалить ВН из списка',
    description: 'Удаляет визуальную новеллу из списка пользователя на VNDB.',
    inputSchema: {
      vnId: z.string().describe('ID визуальной новеллы (например, "v123")'),
    },
  },
  async ({ vnId }) => {
    if (!VNDB_TOKEN) {
      return {
        content: [
          { type: 'text', text: '❌ Ошибка: Токен VNDB не установлен. Укажите VNDB_TOKEN в переменных окружения.' },
        ],
        isError: true,
      };
    }

    try {
      const normalizedId = vnId.startsWith('v') ? vnId : `v${vnId}`;
      await removeVnFromList(normalizedId);

      return {
        content: [
          { type: 'text', text: `✅ Удалено из списка: **${normalizedId}**` },
        ],
      };
    } catch (error) {
      console.error('[MCP] Ошибка удаления:', error);
      return {
        content: [
          { type: 'text', text: `❌ Ошибка: ${error.message}` },
        ],
        isError: true,
      };
    }
  }
);

/**
 * Получить список ВН пользователя
 */
server.registerTool(
  'get_vn_list',
  {
    title: 'Получить список ВН',
    description: 'Получает список визуальных новелл пользователя с указанным статусом.',
    inputSchema: {
      status: z.enum(['all', 'playing', 'finished', 'stalled', 'dropped', 'planning']).optional().default('all').describe('Фильтр по статусу'),
      limit: z.number().min(1).max(100).optional().default(20).describe('Количество результатов (1-100)'),
    },
  },
  async ({ status, limit }) => {
    if (!VNDB_TOKEN) {
      return {
        content: [
          { type: 'text', text: '❌ Ошибка: Токен VNDB не установлен. Укажите VNDB_TOKEN в переменных окружения.' },
        ],
        isError: true,
      };
    }

    try {
      const labelMap = {
        all: undefined,
        playing: LABELS.PLAYING,
        finished: LABELS.FINISHED,
        stalled: LABELS.STALLED,
        dropped: LABELS.DROPPED,
        planning: LABELS.NO_LABEL,
      };

      const result = await getUserVnList({
        label: labelMap[status],
        limit,
      });

      if (!result.results || result.results.length === 0) {
        return {
          content: [
            { type: 'text', text: status === 'all' ? '📭 Список пуст' : `📭 Нет ВН со статусом "${status}"` },
          ],
        };
      }

      const statusNames = {
        [LABELS.PLAYING]: '🎮',
        [LABELS.FINISHED]: '✅',
        [LABELS.STALLED]: '⏸️',
        [LABELS.DROPPED]: '❌',
        [LABELS.NO_LABEL]: '📋',
      };

      const formattedList = result.results.map((item, index) => {
        const vnTitle = item.vn?.title || 'Неизвестно';
        const vote = item.vote ? `${item.vote / 10}/10` : '';
        const labels = item.labels || [];
        const statusIcon = labels.length > 0 
          ? labels.map(l => statusNames[l] || '').join(' ')
          : '📋';
        
        return `${index + 1}. ${statusIcon} **${vnTitle}** (${item.id})${vote ? ` | ${vote}` : ''}`;
      }).join('\n');

      return {
        content: [
          { type: 'text', text: `📚 Список ВН (${result.results.length} из ${result.count || result.results.length}):\n\n${formattedList}` },
        ],
      };
    } catch (error) {
      console.error('[MCP] Ошибка получения списка:', error);
      return {
        content: [
          { type: 'text', text: `❌ Ошибка: ${error.message}` },
        ],
        isError: true,
      };
    }
  }
);

/**
 * Проверка подключения и получение информации о пользователе
 */
server.registerTool(
  'check_auth',
  {
    title: 'Проверить авторизацию',
    description: 'Проверяет подключение к VNDB API и получает информацию о текущем пользователе.',
    inputSchema: {},
  },
  async () => {
    if (!VNDB_TOKEN) {
      return {
        content: [
          { type: 'text', text: '❌ Токен VNDB не установлен.\n\n' +
            'Как настроить:\n' +
            '1. Откройте https://vndb.org/u/tokens\n' +
            '2. Создайте новый токен с разрешениями **listread** и **listwrite**\n' +
            '3. Установите переменную окружения:\n' +
            '   - Windows: `setx VNDB_TOKEN ваш-токен`\n' +
            '   - Linux/Mac: `export VNDB_TOKEN=ваш-токен`\n' +
            '   - Или добавьте в .env файл' },
        ],
        isError: true,
      };
    }

    try {
      const userInfo = await getUserInfo();

      const username = userInfo.username || 'Неизвестно';
      const permissions = userInfo.permissions?.join(', ') || 'нет';

      return {
        content: [
          { type: 'text', text: `✅ Подключено к VNDB API\n\n` +
            `👤 Пользователь: **${username}**\n` +
            `🔑 Разрешения: ${permissions}\n\n` +
            `Токен установлен: ✅` },
        ],
      };
    } catch (error) {
      console.error('[MCP] Ошибка проверки авторизации:', error);
      return {
        content: [
          { type: 'text', text: `❌ Ошибка авторизации: ${error.message}\n\n` +
            'Проверьте, что токен установлен правильно и имеет разрешения listread и listwrite.' },
        ],
        isError: true,
      };
    }
  }
);

// --- Запуск сервера ---
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('✅ VNDB MCP Server готов к работе.');
  console.error(`🔑 Токен установлен: ${VNDB_TOKEN ? '✅' : '❌'}`);
  if (!VNDB_TOKEN) {
    console.error('⚠️  Установите VNDB_TOKEN для работы с пользовательскими списками.');
  }
}

main().catch(console.error);
