import { useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowDownLeft,
  ArrowRight,
  ArrowUpRight,
  ArrowLeft,
  Check,
  Copy,
  Eye,
  EyeOff,
  History,
  House,
  Pencil,
  Settings,
  Users,
  Zap,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  Scan,
  ScanLine,
  ShieldCheck,
} from 'lucide-react'
import encodeQR from 'qr'
import '../tokens.css'
import '../app.css'
import '../index.css'
import '../satspath.css'
import Portrait from './Portrait'
import BrandMark from '../components/BrandMark'
import { BalanceCard, QuickPeople, ThemeButton, WalletActions } from '../components/mobile/HomeParts'
import { WalletSearch, Segments, searchable } from '../components/mobile/WalletTools'
import { ContactDirectory, type AddressEntry } from '../components/mobile/ContactDirectory'
import './mobile.css'

// This entry point is only served by Vite in development. No wallet providers or payment requests.
const tabs = { home: 'Inicio', activity: 'Actividad', contacts: 'Contactos', security: 'Ajustes' }
const icons = { home: House, activity: History, contacts: Users, security: Settings }
const titles = {
  ...tabs,
  send: 'Enviar',
  amount: 'Elegí el importe',
  review: 'Revisar envío',
  sent: 'Envío simulado',
  receive: 'Recibir',
  scan: 'Escanear QR',
  swap: 'Cambiar',
  detail: 'Detalle del movimiento',
}
type Page = keyof typeof titles
type Tab = keyof typeof tabs
const people: AddressEntry[] = [
  { name: 'Lucía Vera', address: 'lucia@demo.invalid', favorite: true },
  { name: 'Tomás Sol', address: 'tomas@demo.invalid' },
  { name: 'Sofía Díaz', address: 'sofia@demo.invalid' },
  { name: 'Mateo Ruiz', address: 'mateo@demo.invalid' },
]
const initialHistory = [
  { id: 'a', day: 'Hoy', person: 0, network: 'Lightning', time: '10:42', amount: -12500 },
  { id: 'b', day: 'Hoy', person: 1, network: 'Arkade', time: '09:28', amount: 32500 },
  { id: 'c', day: 'Ayer', person: 0, network: 'Lightning', time: '18:03', amount: 7400 },
  { id: 'd', day: 'Ayer', person: 3, network: 'Bitcoin', time: '16:30', amount: -48000 },
  { id: 'e', day: 'Ayer', person: 2, network: 'Arkade', time: '13:10', amount: -900 },
]
type Movement = (typeof initialHistory)[number]
const sats = (n: number) => n.toLocaleString('es-AR') + ' sats'
const usd = (cents: number) => (cents / 100).toFixed(2).replace('.', ',') + ' USD'

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className='preview-row'>
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  )
}

function Disclosure({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details>
      <summary>
        {title}
        <ChevronDown size={18} />
      </summary>
      <div>{children}</div>
    </details>
  )
}

function AmountField({ amount, onChange }: { amount: string; onChange: (value: string) => void }) {
  return (
    <label className='preview-number'>
      <input
        inputMode='numeric'
        aria-label='Importe en sats'
        autoComplete='off'
        placeholder='0'
        value={amount}
        onFocus={(e) => e.target.select()}
        onChange={(e) => {
          if (/^\d{0,7}$/.test(e.target.value)) onChange(e.target.value)
        }}
      />
      <span>sats</span>
    </label>
  )
}

function Receive() {
  const [amount, setAmount] = useState('12500')
  const [editing, setEditing] = useState(false)
  const [copied, setCopied] = useState('')
  const [network, setNetwork] = useState('Lightning')
  const data = 'DAEMON DEMO | ' + network + ' | ' + Number(amount) + ' sats'
  const code = encodeQR(data, 'svg', { border: 4, ecc: 'medium' })
  return (
    <>
      <Segments
        label='Red'
        options={['Lightning', 'Arkade', 'Bitcoin']}
        value={network}
        onSelect={(n) => {
          setNetwork(n)
          setCopied('')
        }}
      />
      {editing ? (
        <form
          className='preview-edit'
          onSubmit={(e) => {
            e.preventDefault()
            setEditing(false)
            setCopied('')
          }}
        >
          <AmountField amount={amount} onChange={setAmount} />
          <button className='preview-cta' disabled={!Number(amount)}>
            Listo
          </button>
        </form>
      ) : (
        <>
          <button className='preview-edit-amount' onClick={() => setEditing(true)} aria-label='Editar importe'>
            {sats(Number(amount))}
            <Pencil size={18} />
          </button>
          <img
            className='preview-qr'
            src={'data:image/svg+xml,' + encodeURIComponent(code)}
            alt={'QR de demostración para ' + network}
          />
          <p className='preview-note'>Pedí que escaneen este código desde una wallet compatible con {network}.</p>
          <p className='preview-info'>Este QR de prueba no recibe pagos.</p>
          <button
            className='preview-cta'
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(data)
                setCopied('Código copiado')
              } catch {
                setCopied(data)
              }
            }}
          >
            <Copy size={19} />
            Copiar código
          </button>
          {copied ? (
            <p className='preview-note' role='status'>
              {copied}
            </p>
          ) : null}
        </>
      )}
    </>
  )
}

function Scanner({ onRead }: { onRead: (address: string) => void }) {
  const [mode, setMode] = useState('Normal')
  const [address, setAddress] = useState('')
  const [result, setResult] = useState('')
  return (
    <>
      <Segments label='Encuadre' options={['Normal', 'QR pequeño', 'Alternativo']} value={mode} onSelect={setMode} />
      <div className='preview-frame'>
        <Scan size={mode === 'Normal' ? 112 : mode === 'QR pequeño' ? 66 : 142} strokeWidth={0.65} />
      </div>
      <p className='preview-note'>Alineá el código con el marco. Esta demo no usa la cámara.</p>
      <div className='dw-group'>
        <Disclosure title='Pegar una dirección'>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              const p = people.find((p) => p.address === address.trim())
              if (p) onRead(p.address)
              else setResult('Usá un alias de la demo, como lucia@demo.invalid.')
            }}
          >
            <input
              aria-label='Dirección de prueba'
              value={address}
              placeholder='lucia@demo.invalid'
              onChange={(e) => setAddress(e.target.value)}
            />
            <button className='preview-cta'>Revisar dirección</button>
          </form>
        </Disclosure>
        <Disclosure title='Leer QR desde una imagen'>
          <input
            type='file'
            aria-label='Imagen del código'
            accept='image/*'
            onChange={async (e) => {
              const file = e.target.files?.[0]
              if (!file) return
              try {
                const { default: QrScanner } = await import('qr-scanner')
                const { data } = await QrScanner.scanImage(file, { returnDetailedScanResult: true })
                const match = people.find((p) => p.address === data)
                if (match) onRead(match.address)
                else
                  setResult(
                    data.startsWith('DAEMON DEMO | ')
                      ? 'QR de demostración leído. No permite recibir pagos.'
                      : 'Solo se admiten códigos de la demo.',
                  )
              } catch {
                setResult('No se pudo leer el QR. Probá con otra imagen.')
              }
            }}
          />
        </Disclosure>
      </div>
      {result ? (
        <p className='preview-note' role='status'>
          {result}
        </p>
      ) : null}
      <button className='preview-cta' onClick={() => onRead(people[0].address)}>
        Simular lectura <ArrowRight size={20} />
      </button>
    </>
  )
}

function Movements({
  rows,
  hidden,
  onSelect,
}: {
  rows: Movement[]
  hidden: boolean
  onSelect: (tx: Movement) => void
}) {
  return (
    <div className='dw-group'>
      {rows.map((row) => {
        const { person, network, time, amount } = row
        const sent = amount < 0
        const Icon = sent ? ArrowUpRight : ArrowDownLeft
        return (
          <button type='button' key={row.id} className='dw-line preview-row-button' onClick={() => onSelect(row)}>
            <span className={'preview-direction ' + (sent ? 'sent' : 'received')}>
              <Icon size={21} strokeWidth={2.15} />
            </span>
            <span className='dw-person'>
              <strong>{people[person].name}</strong>
              <small>
                {network} · {time}
              </small>
            </span>
            <span className={'preview-amount ' + (sent ? '' : 'received')}>
              {hidden ? '•••••' : (sent ? '−' : '+') + sats(Math.abs(amount))}
            </span>
          </button>
        )
      })}
    </div>
  )
}

function Activity({
  history,
  hidden,
  onSelect,
}: {
  history: Movement[]
  hidden: boolean
  onSelect: (tx: Movement) => void
}) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('Todo')
  const rows = history.filter(
    ({ person, network, amount }) =>
      (filter === 'Todo' || (filter === 'Enviados' ? amount < 0 : amount > 0)) &&
      searchable(
        [
          people[person].name,
          people[person].address,
          network,
          ...(hidden ? [] : [sats(Math.abs(amount)), Math.abs(amount)]),
        ].join(' '),
      ).includes(searchable(query)),
  )
  return (
    <>
      <WalletSearch label={hidden ? 'Nombre o red' : 'Nombre, importe o red'} value={query} onChange={setQuery} />
      <Segments label='Movimientos' options={['Todo', 'Enviados', 'Recibidos']} value={filter} onSelect={setFilter} />
      {!rows.length && <p role='status'>No encontramos movimientos.</p>}
      {['Hoy', 'Ayer'].map((day) => {
        const items = rows.filter((row) => row.day === day)
        return items.length ? (
          <section key={day}>
            <h3 className='dw-caption'>{day}</h3>
            <Movements rows={items} hidden={hidden} onSelect={onSelect} />
          </section>
        ) : null
      })}
    </>
  )
}

function Swap() {
  const [offer, setOffer] = useState(0)
  const [updated, setUpdated] = useState(false)
  const [reviewed, setReviewed] = useState(false)
  const gross = updated ? 9150 : 9200
  const fees = [35, 60]
  const net = usd(gross - fees[offer])
  return (
    <>
      <div className='dw-wave' aria-live='polite'>
        <div className='preview-label'>Intercambiás 100.000 sats</div>
        <div className='preview-total'>
          {net.split(' ')[0]} <span>USD</span>
        </div>
        <p>Importe neto estimado</p>
      </div>
      <h2>Ofertas de ejemplo</h2>
      {fees.map((fee, i) => (
        <button
          className='dw-group preview-offer'
          key={fee}
          aria-pressed={offer === i}
          onClick={() => {
            setOffer(i)
            setReviewed(false)
          }}
        >
          <span>
            Proveedor {i ? 'B' : 'A'}
            <small>Comisión de {usd(fee)}</small>
          </span>
          {usd(gross - fee)}
          {offer === i ? <CircleCheck size={19} /> : <ChevronRight size={19} />}
        </button>
      ))}
      <div className='dw-group'>
        <Row label='Valor bruto' value={usd(gross)} />
        <Row label='Recibís' value={net} />
      </div>
      {updated ? (
        <p role='status' className='preview-note'>
          {reviewed
            ? 'Cambio simulado sin fondos reales.'
            : 'Cambió la cotización. Revisá el importe antes de aceptar.'}
        </p>
      ) : null}
      <button
        className='preview-cta secondary'
        onClick={() => {
          if (updated && !reviewed) setReviewed(true)
          else {
            setUpdated(!updated)
            setReviewed(false)
          }
        }}
      >
        {!updated ? 'Actualizar cotización' : reviewed ? 'Volver a comparar' : 'Simular cambio'}
      </button>
    </>
  )
}

function Security() {
  return (
    <>
      <div className='preview-protection'>
        <h2>
          <ShieldCheck size={20} />
          Protección de la wallet
        </h2>
        <p>Antes de cambiar de dispositivo, comprobá que tenés una copia de recuperación.</p>
      </div>
      <h2>Acceso y recuperación</h2>
      <div className='dw-group'>
        <Disclosure title='Bloqueo automático'>
          Al dejar de usar la wallet, el bloqueo protege el acceso desde este dispositivo.
        </Disclosure>
        <Disclosure title='Contraseña'>
          Usá una contraseña única. Nunca la compartas ni la ingreses en esta demo.
        </Disclosure>
        <Disclosure title='Copia de recuperación'>
          Guardá tu copia fuera de línea, en un lugar seguro. No compartas tu frase de recuperación.
        </Disclosure>
      </div>
      <h2>Acciones delicadas</h2>
      <div className='dw-group'>
        <Disclosure title='Restablecer la wallet'>
          Restablecer elimina los datos locales. Necesitás una copia para recuperar el acceso. Esta acción está
          desactivada en la demo.
        </Disclosure>
      </div>
    </>
  )
}

const labels = {
  search: 'Nombre o dirección',
  favorites: 'Favoritos',
  saved: 'Guardados',
  favorite: 'Favorito',
  empty: 'No encontramos contactos.',
}
function Preview() {
  const [stack, setStack] = useState<Page[]>(['home'])
  const page = stack[stack.length - 1]
  const [dark, setDark] = useState(false)
  const [hidden, setHidden] = useState(false)
  const [balance, setBalance] = useState(248500)
  const [history, setHistory] = useState(initialHistory)
  const [tx, setTx] = useState(history[0])
  const [contacts, setContacts] = useState(people)
  const [person, setPerson] = useState(people[0])
  const [amount, setAmount] = useState('')
  const fee = 12
  const total = Number(amount) + fee
  const isTab = page in tabs
  const change = (next: Page[]) => {
    setStack(next)
    window.scrollTo(0, 0)
    document.querySelector('.preview-body')?.scrollTo(0, 0)
  }
  const open = (next: Page) => change([...stack, next])
  const select = (tab: Tab) => change([tab])
  const pick = (address: string) => {
    const chosen = people.find((item) => item.address === address)
    if (!chosen) return
    setPerson(chosen)
    setAmount('')
    open('amount')
  }
  const detail = (item: Movement) => {
    setTx(item)
    open('detail')
  }
  const toggleTheme = () => {
    document.documentElement.classList.toggle('palette-dark', !dark)
    setDark(!dark)
  }
  const send = () => {
    if (total > balance || !Number(amount) || page !== 'review') return
    const item = {
      id: String(history.length),
      day: 'Hoy',
      network: 'Lightning',
      person: people.indexOf(person),
      amount: -total,
      time: new Date().toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' }),
    }
    setBalance(balance - total)
    setHistory([item, ...history])
    change(['home', 'sent'])
  }
  const themeButton = <ThemeButton dark={dark} label={dark ? 'Modo claro' : 'Modo oscuro'} onClick={toggleTheme} />
  const hideLabel = hidden ? 'Mostrar saldo' : 'Ocultar saldo'
  return (
    <main className='preview-shell'>
      <div className='preview-body'>
        <header className='preview-header'>
          {page === 'home' ? (
            <>
              <BrandMark size={34} />
              <h1>Daemon Wallet</h1>
            </>
          ) : (
            <>
              {!isTab && (
                <button aria-label='Volver' className='preview-back' onClick={() => change(stack.slice(0, -1))}>
                  <ArrowLeft size={23} />
                </button>
              )}
              <h1>{titles[page]}</h1>
            </>
          )}
          <span className='preview-tag'>Demo</span>
          <div className='preview-spacer' />
          {page === 'home' || page === 'security' ? (
            themeButton
          ) : page === 'activity' ? (
            <button className='dw-theme-button' aria-label={hideLabel} onClick={() => setHidden(!hidden)}>
              {hidden ? <EyeOff size={20} /> : <Eye size={20} />}
            </button>
          ) : null}
        </header>
        <div key={page} className={'preview-panel preview-' + page}>
          {page === 'home' && (
            <>
              <BalanceCard
                title='Saldo total'
                amount={balance.toLocaleString('es-AR')}
                visible={!hidden}
                unit='sats'
                toggle={() => setHidden(!hidden)}
                toggleLabel={hideLabel}
                secondary={
                  '≈ US$ ' +
                  (balance * 0.00092).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
                }
              />
              <WalletActions
                label='Acciones rápidas'
                items={{
                  send: { label: 'Enviar', onClick: () => open('send') },
                  receive: { label: 'Recibir', onClick: () => open('receive') },
                  swap: { label: 'Cambiar', onClick: () => open('swap') },
                  scan: { label: 'Escanear', onClick: () => open('scan') },
                }}
              />
              <QuickPeople
                people={contacts}
                heading='Envío rápido'
                all='Contactos'
                more='Otro'
                onAll={() => select('contacts')}
                onPick={pick}
                onMore={() => open('send')}
                portrait={(item) => <Portrait index={people.findIndex((p) => p.address === item.address)} />}
              />
              <section className='preview-latest'>
                <div className='dw-section-top'>
                  <h2>Actividad reciente</h2>
                  <button onClick={() => select('activity')}>
                    Ver toda <ChevronRight size={16} />
                  </button>
                </div>
                <Movements rows={history.slice(0, 3)} hidden={hidden} onSelect={detail} />
              </section>
            </>
          )}
          {(page === 'contacts' || page === 'send') && (
            <>
              {page === 'send' && (
                <>
                  <button className='preview-cta secondary' onClick={() => open('scan')}>
                    <ScanLine size={21} />
                    Escanear QR o pegar dirección
                  </button>
                  <h2>¿A quién le enviás?</h2>
                </>
              )}
              <ContactDirectory
                people={contacts}
                labels={labels}
                onChoose={pick}
                onFavorite={(address) =>
                  setContacts(contacts.map((p) => (p.address === address ? { ...p, favorite: !p.favorite } : p)))
                }
              />
            </>
          )}
          {(page === 'amount' || page === 'review') && (
            <div className='dw-group dw-line preview-payee'>
              <span className='dw-face'>
                <Portrait index={people.indexOf(person)} />
              </span>
              <span className='dw-person'>
                <strong>{person.name}</strong>
                <small>{person.address}</small>
              </span>
              <Zap size={18} color='var(--sun-accent)' />
            </div>
          )}
          {page === 'amount' && (
            <form
              className='preview-edit'
              onSubmit={(e) => {
                e.preventDefault()
                if (total <= balance && Number(amount) > 0) open('review')
              }}
            >
              <AmountField amount={amount} onChange={setAmount} />
              <div className='preview-presets'>
                {[1000, 5000, 12500].map((n) => (
                  <button type='button' key={n} onClick={() => setAmount(String(n))}>
                    {sats(n)}
                  </button>
                ))}
              </div>
              {total > balance ? (
                <p role='alert'>El importe y la comisión superan tu saldo.</p>
              ) : (
                <p className='preview-note'>{hidden ? 'Saldo oculto' : 'Disponible · ' + sats(balance)}</p>
              )}
              <button className='preview-cta' disabled={!Number(amount) || total > balance}>
                Revisar envío <ArrowRight size={20} />
              </button>
            </form>
          )}
          {page === 'review' && (
            <>
              <div className='preview-center'>
                <p>Total a descontar</p>
                <strong>{sats(total)}</strong>
              </div>
              <div className='dw-group'>
                <Row label='Recibe' value={sats(Number(amount))} />
                <Row label='Comisión' value={sats(fee)} />
                <Row label='Red' value='Lightning' />
                <Disclosure title='Verificación SatsPath'>
                  Alias de prueba · {person.address}. La demo no solicita facturas.
                </Disclosure>
              </div>
              <p className='preview-note'>Esta simulación no mueve fondos reales.</p>
              <button className='preview-cta' onClick={send}>
                Simular envío <ArrowUpRight size={20} />
              </button>
            </>
          )}
          {page === 'sent' && (
            <>
              <div className='preview-center'>
                <span className='preview-done'>
                  <Check size={42} />
                </span>
                <strong>{sats(Number(amount))}</strong>
                <p>Para {person.name}</p>
              </div>
              <p className='preview-note' role='status'>
                Listo. Solo cambió tu saldo de prueba.
              </p>
              <button className='preview-cta' onClick={() => select('home')}>
                Volver al inicio
              </button>
            </>
          )}
          {page === 'receive' && <Receive />}
          {page === 'scan' && <Scanner onRead={pick} />}
          {page === 'activity' && <Activity history={history} hidden={hidden} onSelect={detail} />}
          {page === 'detail' && (
            <>
              <div className='preview-center'>
                <p>
                  {tx.amount < 0 ? 'Enviado a' : 'Recibido de'} {people[tx.person].name}
                </p>
                <strong>{hidden ? '•••••' : sats(Math.abs(tx.amount))}</strong>
              </div>
              <div className='dw-group'>
                <Row label='Dirección' value={people[tx.person].address} />
                <Row label='Red' value={tx.network} />
                <Row label='Fecha' value={tx.day + ' · ' + tx.time} />
                <Row label='Estado' value='Completado' />
              </div>
              <button className='preview-cta' onClick={() => pick(people[tx.person].address)}>
                Enviar a {people[tx.person].name?.split(' ')[0]} <ArrowUpRight size={19} />
              </button>
            </>
          )}
          {page === 'swap' && <Swap />}
          {page === 'security' && <Security />}
        </div>
      </div>
      {isTab ? (
        <nav className='preview-nav' aria-label='Navegación principal'>
          {(Object.keys(tabs) as Tab[]).map((key) => {
            const Icon = icons[key]
            return (
              <button
                type='button'
                key={key}
                aria-current={page === key ? 'page' : undefined}
                onClick={() => select(key)}
              >
                <Icon size={22} strokeWidth={page === key ? 2.35 : 1.75} />
                {tabs[key]}
              </button>
            )
          })}
        </nav>
      ) : null}
    </main>
  )
}
createRoot(document.getElementById('root')!).render(<Preview />)
