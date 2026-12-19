import { useState, useEffect, useRef, useCallback } from 'react'
import { onAuthStateChanged, signOut, type User } from 'firebase/auth'
import {
  collection,
  addDoc,
  deleteDoc,
  updateDoc,
  doc,
  onSnapshot,
  getDocsFromServer,
  query,
  orderBy,
  serverTimestamp,
  writeBatch,
  Timestamp,
} from 'firebase/firestore'
import { auth, db } from './firebase'
import AuthForm from './components/AuthForm'

interface TodoItem {
  id: string
  text: string
  completed: boolean
  /** 並び順（小さいほど上）。order が無い古いタスクは作成日時（ミリ秒）を使う */
  order: number
  /** 作成日時（ミリ秒）。並び順が同じときの順番に使う */
  createdAt: number | null
}

const SWIPE_CLOSE_THRESHOLD = 100

/** Firestore の一括書き込みの上限 */
const BATCH_LIMIT = 500

/** 未完了のタスクを上、完了したタスクを下にまとめ、それぞれ並び順の小さい順に並べる（同じ場合は作成日時、ID の順） */
const sortTodos = (items: TodoItem[]): TodoItem[] =>
  [...items].sort((a, b) =>
    Number(a.completed) - Number(b.completed) ||
    a.order - b.order ||
    (a.createdAt ?? Number.MAX_SAFE_INTEGER) - (b.createdAt ?? Number.MAX_SAFE_INTEGER) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  )

/** 末尾に追加するタスクの並び順（今の最大値 + 1） */
const nextOrder = (items: TodoItem[]): number => {
  const orders = items.map(t => t.order).filter(o => Number.isFinite(o) && o < Number.MAX_SAFE_INTEGER)
  return orders.length === 0 ? 0 : Math.max(...orders) + 1
}

const TODOS_CACHE_KEY = (uid: string) => `todos_cache_${uid}`

const loadCachedTodos = (uid: string): TodoItem[] => {
  try {
    const raw = localStorage.getItem(TODOS_CACHE_KEY(uid))
    if (!raw) return []
    // 並び順を保存する前のキャッシュは、保存されている順番のまま表示する
    return (JSON.parse(raw) as Partial<TodoItem>[]).map((t, i) => ({
      id: t.id ?? '',
      text: t.text ?? '',
      completed: t.completed === true,
      order: typeof t.order === 'number' ? t.order : i,
      createdAt: typeof t.createdAt === 'number' ? t.createdAt : null,
    }))
  } catch {
    return []
  }
}

const saveCachedTodos = (uid: string, items: TodoItem[]) => {
  try {
    localStorage.setItem(TODOS_CACHE_KEY(uid), JSON.stringify(items))
  } catch { /* ignore */ }
}

// 共用の端末で次の人に見えないよう、ログアウト時にキャッシュを消す
const clearCachedTodos = (uid: string) => {
  try {
    localStorage.removeItem(TODOS_CACHE_KEY(uid))
  } catch { /* ignore */ }
}

function usePanelSwipe(onClose: () => void) {
  const [translateY, setTranslateY] = useState(0)
  const [isDragging, setIsDragging] = useState(false)
  const [isSwipeClosing, setIsSwipeClosing] = useState(false)
  const dragStartY = useRef(0)

  const onTouchStart = (e: React.TouchEvent) => {
    dragStartY.current = e.touches[0].clientY
    setTranslateY(0)
    setIsDragging(true)
  }

  const onTouchMove = (e: React.TouchEvent) => {
    e.preventDefault()
    if (!isDragging) return
    const delta = e.touches[0].clientY - dragStartY.current
    setTranslateY(Math.max(0, delta))
  }

  const onTouchEnd = () => {
    if (translateY > SWIPE_CLOSE_THRESHOLD) {
      setIsDragging(false)
      setIsSwipeClosing(true)
      setTimeout(() => {
        setIsSwipeClosing(false)
        setTranslateY(0)
        onClose()
      }, 300)
    } else {
      setIsDragging(false)
      setTranslateY(0)
    }
  }

  const panelStyle: React.CSSProperties = isSwipeClosing
    ? { transform: 'translateY(100%)' }
    : isDragging
    ? { transform: `translateY(${translateY}px)`, transition: 'none' }
    : translateY > 0
    ? { transform: `translateY(${translateY}px)` }
    : {}

  return { panelStyle, isSwipeClosing, onTouchStart, onTouchMove, onTouchEnd }
}

interface DragState {
  id: string
  from: number
  to: number
  dy: number
}

/**
 * 編集モードでつまみをドラッグしてタスクを並べ替える。
 * ドラッグ中はつまんだタスクを指に合わせて動かし、他のタスクを入れ替わる位置へずらす。
 */
function useReorderDrag(ids: string[], onReorder: (ids: string[]) => void) {
  const [drag, setDrag] = useState<DragState | null>(null)
  const itemRefs = useRef(new Map<string, HTMLElement>())
  const measure = useRef<{ startY: number; centers: number[]; slot: number } | null>(null)

  const setItemRef = (id: string) => (el: HTMLElement | null) => {
    if (el) itemRefs.current.set(id, el)
    else itemRefs.current.delete(id)
  }

  const onPointerDown = (id: string) => (e: React.PointerEvent<HTMLElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    const from = ids.indexOf(id)
    if (from < 0) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    const rects = ids.map(i => itemRefs.current.get(i)?.getBoundingClientRect())
    if (rects.some(r => !r)) return
    const rs = rects as DOMRect[]
    // 隣のタスクとの間隔（余白込み）を 1 つ分の移動量にする
    const slot = rs.length > 1
      ? (from + 1 < rs.length ? rs[from + 1].top - rs[from].top : rs[from].top - rs[from - 1].top)
      : rs[from].height
    measure.current = { startY: e.clientY, centers: rs.map(r => r.top + r.height / 2), slot }
    setDrag({ id, from, to: from, dy: 0 })
  }

  const onPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const m = measure.current
    if (!drag || !m) return
    const dy = e.clientY - m.startY
    const center = m.centers[drag.from] + dy
    let to = 0
    m.centers.forEach((c, i) => {
      if (i !== drag.from && c < center) to++
    })
    setDrag({ ...drag, dy, to })
  }

  const finish = () => {
    if (drag && drag.to !== drag.from) {
      const next = [...ids]
      const [moved] = next.splice(drag.from, 1)
      next.splice(drag.to, 0, moved)
      onReorder(next)
    }
    measure.current = null
    setDrag(null)
  }

  /** キーボードでは ↑ / ↓ で 1 つずつ動かす */
  const onKeyDown = (id: string) => (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
    e.preventDefault()
    const from = ids.indexOf(id)
    const to = e.key === 'ArrowUp' ? from - 1 : from + 1
    if (from < 0 || to < 0 || to >= ids.length) return
    const next = [...ids]
    next.splice(from, 1)
    next.splice(to, 0, id)
    onReorder(next)
  }

  /** ドラッグ中のタスクと、ずらすタスクの位置 */
  const itemStyle = (id: string, index: number): React.CSSProperties | undefined => {
    if (!drag || !measure.current) return undefined
    if (id === drag.id) return { transform: `translateY(${drag.dy}px)`, transition: 'none' }
    const { slot } = measure.current
    if (drag.from < drag.to && index > drag.from && index <= drag.to) return { transform: `translateY(${-slot}px)` }
    if (drag.to < drag.from && index >= drag.to && index < drag.from) return { transform: `translateY(${slot}px)` }
    return undefined
  }

  const handleProps = (id: string) => ({
    onPointerDown: onPointerDown(id),
    onPointerMove,
    onPointerUp: finish,
    onPointerCancel: finish,
    onKeyDown: onKeyDown(id),
  })

  return { draggingId: drag?.id ?? null, setItemRef, itemStyle, handleProps }
}

export default function App() {
  const [currentUser, setCurrentUser] = useState<User | null>(null)
  const [authLoading, setAuthLoading] = useState(true)
  const [todos, setTodos] = useState<TodoItem[]>([])
  const [todosLoading, setTodosLoading] = useState(false)

  const [newTodoText, setNewTodoText] = useState('')
  const [showAddPanel, setShowAddPanel] = useState(false)

  const [showEditPanel, setShowEditPanel] = useState(false)
  const [editingTodo, setEditingTodo] = useState<TodoItem | null>(null)
  const [editTodoText, setEditTodoText] = useState('')

  const [showMenu, setShowMenu] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)

  // 編集モード（タスクの削除と並べ替え）
  const [isEditMode, setIsEditMode] = useState(false)

  const [notificationPermission, setNotificationPermission] = useState<NotificationPermission | 'unsupported'>('unsupported')

  const completedCount = todos.filter(t => t.completed).length
  const incompleteCount = todos.filter(t => !t.completed).length
  const progressPercent = todos.length === 0 ? 0 : Math.round((completedCount / todos.length) * 100)

  // タスクを読み込む前の 0 件でバッジを消してしまわないよう、読み込み完了後にのみ更新する
  const [badgeReady, setBadgeReady] = useState(false)

  const updateBadge = useCallback((count: number) => {
    if ('setAppBadge' in navigator) {
      const p = count > 0 ? navigator.setAppBadge(count) : navigator.clearAppBadge()
      p.catch(() => { /* ignore */ })
    }
    // iOS ではページ側で設定したバッジがバックグラウンドで消えることがあるため Service Worker からも設定する
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.ready
        .then(reg => reg.active?.postMessage({ type: 'SET_BADGE', count }))
        .catch(() => { /* ignore */ })
    }
  }, [])

  // リストが変わるたびにバッジを更新する
  useEffect(() => {
    if (!badgeReady) return
    updateBadge(incompleteCount)
  }, [badgeReady, incompleteCount, updateBadge])

  // イベントの処理から最新の値を読めるよう ref にも持つ
  const badgeStateRef = useRef({ ready: false, count: 0 })
  badgeStateRef.current = { ready: badgeReady, count: incompleteCount }
  // 端末内の変更がサーバーへ未送信の間は、サーバーの件数でバッジを上書きしない
  const hasPendingWritesRef = useRef(false)

  useEffect(() => {
    if (!currentUser) return
    const uid = currentUser.uid

    /** サーバーから最新の未完了タスク数を取り直してバッジに反映する */
    const refreshFromServer = async () => {
      try {
        const snapshot = await getDocsFromServer(collection(db, 'users', uid, 'todos'))
        if (hasPendingWritesRef.current || auth.currentUser?.uid !== uid) return
        updateBadge(snapshot.docs.filter(d => d.data().completed !== true).length)
      } catch {
        // オフラインなど。リアルタイム同期が再開したときに更新される
      }
    }

    const handleVisibility = () => {
      const { ready, count } = badgeStateRef.current
      if (!ready) return
      // バックグラウンドへ移行する直前と、アプリに戻ったときにバッジを再設定する
      updateBadge(count)
      // アプリを閉じている間に別の端末などで変わった分は、iOS ではリアルタイム同期の再開が
      // 遅れることがあるため、サーバーから直接取り直す
      if (document.visibilityState === 'visible') void refreshFromServer()
    }

    document.addEventListener('visibilitychange', handleVisibility)
    window.addEventListener('pagehide', handleVisibility)
    // bfcache から復元されたとき
    window.addEventListener('pageshow', handleVisibility)
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility)
      window.removeEventListener('pagehide', handleVisibility)
      window.removeEventListener('pageshow', handleVisibility)
    }
  }, [currentUser, updateBadge])

  const closeAddPanel = useCallback(() => {
    setShowAddPanel(false)
    setNewTodoText('')
  }, [])

  const closeEditPanel = useCallback(() => {
    setShowEditPanel(false)
    setEditingTodo(null)
    setEditTodoText('')
  }, [])

  const addSwipe = usePanelSwipe(closeAddPanel)
  const editSwipe = usePanelSwipe(closeEditPanel)

  useEffect(() => {
    const handleDocumentClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setShowMenu(false)
      }
    }
    document.addEventListener('click', handleDocumentClick)
    return () => document.removeEventListener('click', handleDocumentClick)
  }, [])

  useEffect(() => {
    if ('Notification' in window) {
      setNotificationPermission(Notification.permission)
    }
  }, [])

  useEffect(() => {
    let unsubscribeTodos: (() => void) | null = null

    const unsubscribeAuth = onAuthStateChanged(auth, (user) => {
      setCurrentUser(user)
      setAuthLoading(false)

      if (unsubscribeTodos) {
        unsubscribeTodos()
        unsubscribeTodos = null
        setTodos([])
        setTodosLoading(false)
        setBadgeReady(false)
      }

      if (user) {
        const cached = loadCachedTodos(user.uid)
        if (cached.length > 0) {
          setTodos(cached)
          setBadgeReady(true)
        }
        setTodosLoading(true)

        const todosRef = collection(db, 'users', user.uid, 'todos')
        const q = query(todosRef, orderBy('createdAt', 'asc'))
        unsubscribeTodos = onSnapshot(q, { includeMetadataChanges: true }, (snapshot) => {
          hasPendingWritesRef.current = snapshot.metadata.hasPendingWrites
          const items = sortTodos(snapshot.docs.map(d => {
            // 書き込み中の createdAt は端末の時刻で見積もる
            const data = d.data({ serverTimestamps: 'estimate' })
            const createdAt = data.createdAt instanceof Timestamp ? data.createdAt.toMillis() : null
            return {
              id: d.id,
              text: data.text as string,
              completed: data.completed as boolean,
              // 並べ替える前の古いタスクには order が無いため、作成日時の順に並べる
              order: typeof data.order === 'number' ? data.order : (createdAt ?? Number.MAX_SAFE_INTEGER),
              createdAt,
            }
          }))
          setTodos(items)
          setTodosLoading(false)
          setBadgeReady(true)
          saveCachedTodos(user.uid, items)
        })

        if ('Notification' in window && Notification.permission === 'default') {
          Notification.requestPermission().then(result => {
            setNotificationPermission(result)
          })
        }
      }
    })

    return () => {
      unsubscribeAuth()
      unsubscribeTodos?.()
    }
  }, [])

  const addTodo = async () => {
    if (!currentUser || newTodoText.trim() === '') return
    const text = newTodoText.trim()
    closeAddPanel()
    await addDoc(collection(db, 'users', currentUser.uid, 'todos'), {
      text,
      completed: false,
      order: nextOrder(todos),
      createdAt: serverTimestamp(),
    })
  }

  const toggleTodo = async (id: string) => {
    if (!currentUser) return
    const todo = todos.find(t => t.id === id)
    if (todo) {
      await updateDoc(doc(db, 'users', currentUser.uid, 'todos', id), {
        completed: !todo.completed,
      })
    }
  }

  const deleteTodo = async (id: string) => {
    if (!currentUser) return
    await deleteDoc(doc(db, 'users', currentUser.uid, 'todos', id))
  }

  const openEditPanel = (todo: TodoItem) => {
    setEditingTodo(todo)
    setEditTodoText(todo.text)
    setShowEditPanel(true)
  }

  const updateTodo = async () => {
    if (!currentUser || !editingTodo || editTodoText.trim() === '') return
    const id = editingTodo.id
    const text = editTodoText.trim()
    closeEditPanel()
    await updateDoc(doc(db, 'users', currentUser.uid, 'todos', id), { text })
  }

  const deleteTodoAndClose = async () => {
    if (!currentUser || !editingTodo) return
    const id = editingTodo.id
    closeEditPanel()
    await deleteTodo(id)
  }

  const deleteCompletedTodos = async () => {
    if (!currentUser) return
    const completed = todos.filter(t => t.completed)
    await Promise.all(
      completed.map(t => deleteDoc(doc(db, 'users', currentUser!.uid, 'todos', t.id)))
    )
  }

  /**
   * 並べ替えた順番で order を 0 から振り直す。
   * 完了したタスクは常に下にまとめるため、未完了 → 完了の順に分けてから振る
   */
  const reorderTodos = async (orderedIds: string[]) => {
    if (!currentUser) return
    const byId = new Map(todos.map(t => [t.id, t]))
    const moved = orderedIds
      .map(id => byId.get(id))
      .filter((t): t is TodoItem => t !== undefined)
    const reordered = [...moved.filter(t => !t.completed), ...moved.filter(t => t.completed)]
      .map((t, i) => ({ ...t, order: i }))
    // 保存の完了を待たずに画面へ反映する
    setTodos(reordered)
    try {
      for (let i = 0; i < reordered.length; i += BATCH_LIMIT) {
        const batch = writeBatch(db)
        for (const t of reordered.slice(i, i + BATCH_LIMIT)) {
          batch.update(doc(db, 'users', currentUser.uid, 'todos', t.id), { order: t.order })
        }
        await batch.commit()
      }
    } catch (e) {
      // 他の端末で削除されたタスクが含まれていた場合など。画面は次の同期で正しい順番に戻る
      console.error('並べ替えの保存に失敗しました', e)
    }
  }

  const reorderDrag = useReorderDrag(todos.map(t => t.id), reorderTodos)

  const startEditMode = () => {
    setShowMenu(false)
    setIsEditMode(true)
  }

  const logout = async () => {
    setShowMenu(false)
    setIsEditMode(false)
    updateBadge(0)
    if (currentUser) clearCachedTodos(currentUser.uid)
    await signOut(auth)
  }

  const openAddPanel = () => {
    setShowAddPanel(true)
    setNewTodoText('')
  }

  if (authLoading) {
    return (
      <div className="loading-screen">
        <div className="loading-spinner"></div>
      </div>
    )
  }

  if (!currentUser) {
    return <AuthForm />
  }

  const overlayVisible = (showAddPanel || showEditPanel) && !addSwipe.isSwipeClosing && !editSwipe.isSwipeClosing

  return (
    <div className="todo-app">
      <div className="sticky-top">
        <header className="app-header">
          <h1>Todoリスト</h1>
          {isEditMode ? (
            <button className="edit-done-btn" onClick={() => setIsEditMode(false)}>完了</button>
          ) : (
            <div className="hamburger-menu" ref={menuRef}>
              <button
                className="hamburger-btn"
                onClick={() => setShowMenu(v => !v)}
                aria-label="メニューを開く"
                aria-expanded={showMenu}
              >
                <span className="hamburger-line"></span>
                <span className="hamburger-line"></span>
                <span className="hamburger-line"></span>
              </button>
              {showMenu && (
                <div className="menu-dropdown menu-fade-enter">
                  <div className="menu-account">
                    <span className="menu-account-email">{currentUser.email}</span>
                  </div>
                  <div className="menu-divider"></div>
                  <button className="menu-item-btn" onClick={startEditMode}>
                    <svg className="menu-item-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M12 20h9"/>
                      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>
                    </svg>
                    編集
                  </button>
                  <div className="menu-divider"></div>
                  <button className="menu-logout-btn" onClick={logout}>
                    <svg className="menu-logout-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
                      <polyline points="16 17 21 12 16 7"/>
                      <line x1="21" y1="12" x2="9" y2="12"/>
                    </svg>
                    ログアウト
                  </button>
                </div>
              )}
            </div>
          )}
        </header>

        <div className="progress-section">
          <div className="progress-labels">
            <div className="progress-labels-left">
              {completedCount > 0 && (
                <button
                  className="delete-completed-btn"
                  onClick={deleteCompletedTodos}
                  title={`チェック済み ${completedCount} 件を削除`}
                >完了済みを削除</button>
              )}
              <span>進捗 {progressPercent}%</span>
            </div>
            <span>{completedCount} / {todos.length} 完了</span>
          </div>
          <div className="progress-bar-track">
            <div className="progress-bar-fill" style={{ width: progressPercent + '%' }}></div>
          </div>
        </div>

        {notificationPermission === 'denied' && (
          <div className="notification-banner">
            バッジを表示するには、設定 › Safari › 通知 で許可してください
          </div>
        )}
      </div>

      <div className={`todo-list${isEditMode ? ' editing' : ''}`}>
        {isEditMode && todos.map((todo, index) => (
          <div
            key={todo.id}
            ref={reorderDrag.setItemRef(todo.id)}
            className={`todo-item edit-item${todo.completed ? ' completed' : ''}${reorderDrag.draggingId === todo.id ? ' dragging' : ''}`}
            style={reorderDrag.itemStyle(todo.id, index)}
          >
            <button
              className="edit-item-delete-btn"
              onClick={() => deleteTodo(todo.id)}
              aria-label={`「${todo.text}」を削除`}
            >
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="3 6 5 6 21 6"/>
                <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
                <path d="M10 11v6"/>
                <path d="M14 11v6"/>
                <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>
              </svg>
            </button>
            <span className="todo-text">{todo.text}</span>
            <button
              className="drag-handle"
              aria-label={`「${todo.text}」を並べ替え（↑↓キーで移動）`}
              {...reorderDrag.handleProps(todo.id)}
            >
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <line x1="4" y1="8" x2="20" y2="8"/>
                <line x1="4" y1="12" x2="20" y2="12"/>
                <line x1="4" y1="16" x2="20" y2="16"/>
              </svg>
            </button>
          </div>
        ))}
        {!isEditMode && todos.map(todo => (
          <div
            key={todo.id}
            className={`todo-item${todo.completed ? ' completed' : ''}`}
            onClick={() => openEditPanel(todo)}
          >
            <span onClick={e => e.stopPropagation()}>
              <input
                type="checkbox"
                checked={todo.completed}
                onChange={() => toggleTodo(todo.id)}
              />
            </span>
            <span className="todo-text">{todo.text}</span>
          </div>
        ))}
        {todos.length === 0 && !todosLoading && (
          <p className="empty-message">タスクがありません。＋ボタンで追加してください。</p>
        )}
      </div>

      {!isEditMode && (
        <button className="fab" onClick={openAddPanel} aria-label="タスクを追加">
          <span className="fab-icon">＋</span>
        </button>
      )}

      {overlayVisible && (
        <div
          className="overlay fade-enter"
          onClick={showAddPanel ? closeAddPanel : closeEditPanel}
        ></div>
      )}

      {showAddPanel && (
        <div
          className={`add-panel${addSwipe.isSwipeClosing ? ' slide-up-leave' : ' slide-up-enter'}`}
          style={addSwipe.panelStyle}
          onTouchStart={addSwipe.onTouchStart}
          onTouchMove={addSwipe.onTouchMove}
          onTouchEnd={addSwipe.onTouchEnd}
        >
          <div className="add-panel-handle"></div>
          <div className="add-panel-header">
            <button className="close-btn" onClick={closeAddPanel} aria-label="閉じる">✕</button>
            <h2 className="add-panel-title">タスクを追加</h2>
          </div>
          <input
            value={newTodoText}
            onChange={e => setNewTodoText(e.target.value)}
            type="text"
            className="add-panel-input"
            placeholder="新しいタスクを入力..."
            autoFocus
          />
          <div className="add-panel-actions">
            <button className="add-btn" onClick={addTodo} disabled={newTodoText.trim() === ''}>追加</button>
          </div>
        </div>
      )}

      {showEditPanel && (
        <div
          className={`add-panel${editSwipe.isSwipeClosing ? ' slide-up-leave' : ' slide-up-enter'}`}
          style={editSwipe.panelStyle}
          onTouchStart={editSwipe.onTouchStart}
          onTouchMove={editSwipe.onTouchMove}
          onTouchEnd={editSwipe.onTouchEnd}
        >
          <div className="add-panel-handle"></div>
          <div className="add-panel-header">
            <button className="close-btn" onClick={closeEditPanel} aria-label="閉じる">✕</button>
            <h2 className="add-panel-title">タスクを編集</h2>
          </div>
          <input
            value={editTodoText}
            onChange={e => setEditTodoText(e.target.value)}
            type="text"
            className="add-panel-input"
            placeholder="タスクを入力..."
            autoFocus
          />
          <div className="add-panel-actions edit-panel-actions">
            <button className="delete-btn edit-delete-btn" onClick={deleteTodoAndClose}>削除</button>
            <button className="add-btn" onClick={updateTodo} disabled={editTodoText.trim() === ''}>保存</button>
          </div>
        </div>
      )}
    </div>
  )
}
