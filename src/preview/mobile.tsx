import { useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowDownLeft,
  ArrowRight,
  ArrowUpRight,
  BadgeCheck,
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
import { WalletTools, WalletSearch, Segments, searchable, type Tool } from '../components/mobile/WalletTools'
import { ContactDirectory, Identity, type AddressEntry } from '../components/mobile/ContactDirectory'
import './mobile.css'

// This entry point is only served by Vite in development. No wallet providers or payment requests.
const labels = {
  send: 'Enviar',
  receive: 'Recibir',
  scan: 'Escanear',
  activity: 'Actividad',
  contacts: 'Contactos',
  swap: 'Intercambiar',
  security: 'Seguridad',
}
const titles = { ...labels, send: 'Revisar envío', scan: 'Escanear QR', swap: 'Comparar ofertas' }
const hints = {
  send: 'Primero, a quién le pagás y cuánto sale de tu wallet. La verificación técnica se puede desplegar antes de confirmar.',
  receive:
    'Cambiá de red sin perder el importe. El QR y la explicación se actualizan juntos para evitar que compartas el código equivocado.',
  scan: 'Probá los dos encuadres. Si la cámara falla, podés seguir con una dirección o una imagen.',
  activity: 'Buscá por contacto, importe o red. Los filtros te permiten ver solo lo que enviaste o recibiste.',
  contacts:
    'Marcá un favorito y elegí un contacto para revisar un envío. La dirección queda visible para distinguir nombres parecidos.',
  swap: 'Compará cuánto te llega después de las comisiones. Si cambia la cotización, revisá las condiciones antes de aceptar.',
  security:
    'Consultá qué protege tu acceso y cómo recuperar la wallet. Las acciones irreversibles van en una sección separada.',
}
const people: AddressEntry[] = [
  { name: 'Lucía Vera', address: 'lucia@demo.invalid', favorite: true },
  { name: 'Tomás Sol', address: 'tomas@demo.invalid' },
  { name: 'Lucía Torres', address: 'l.torres@demo.invalid' },
  { name: 'Mateo Ruiz', address: 'mateo@demo.invalid' },
]
const history = [
  { day: 'Hoy', person: 0, network: 'Lightning', time: '10:42', amount: -12500 },
  { day: 'Hoy', person: 1, network: 'Arkade', time: '09:28', amount: 32500 },
  { day: 'Ayer', person: 0, network: 'Lightning', time: '18:03', amount: 7400 },
  { day: 'Ayer', person: 3, network: 'Bitcoin', time: '16:30', amount: -48000 },
  { day: 'Ayer', person: 2, network: 'Arkade', time: '13:10', amount: -900 },
]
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

function Send({ person }: { person: AddressEntry }) {
  const [sent, setSent] = useState(false)
  return (
    <>
      <div className='dw-wave'>
        <div className='preview-label'>
          <i />
          Total a debitar
        </div>
        <div className='preview-total'>
          12.512 <span>sats</span>
        </div>
        <p>Incluye 12 sats de comisión</p>
      </div>
      <div className='dw-group dw-line'>
        <Identity person={person} />
        <span className='preview-verified'>
          <BadgeCheck size={16} color='var(--sp-signal-text)' />
          Alias verificado
        </span>
      </div>
      <div className='dw-group'>
        <Row label='Recibe' value='12.500 sats' />
        <Row label='Red' value='Lightning' />
        <Row label='Comisión' value='12 sats' />
        <Disclosure title='Verificación SatsPath'>
          Alias de prueba · {person.address}
          <br />
          Verificación DNSSEC simulada. No se solicitó una factura.
        </Disclosure>
      </div>
      <p className='preview-note' role='status'>
        {sent ? 'Envío simulado. No se movieron fondos.' : 'Simulación sin fondos reales'}
      </p>
      <button className='preview-cta' onClick={() => setSent(!sent)}>
        {sent ? 'Volver a revisar' : 'Simular envío'}
        {sent ? <CircleCheck size={18} /> : <ArrowUpRight size={20} />}
      </button>
    </>
  )
}

function Receive({ scan }: { scan: () => void }) {
  const [network, setNetwork] = useState('Lightning')
  const code = encodeQR('DAEMON DEMO | ' + network + ' | 12500 sats', 'svg', { border: 4, ecc: 'medium' })
  return (
    <>
      <Segments label='Red' options={['Lightning', 'Arkade', 'Bitcoin']} value={network} onSelect={setNetwork} />
      <div className='preview-receive' aria-live='polite'>
        <strong>12.500 sats</strong>
        <p>Por {network}</p>
      </div>
      <img
        className='preview-qr'
        src={'data:image/svg+xml,' + encodeURIComponent(code)}
        alt={'QR de demostración para ' + network}
      />
      <div className='dw-group'>
        <Row label='Usá este formato con' value={'Wallet ' + network} />
      </div>
      <p className='preview-note'>QR de demostración. No permite recibir pagos.</p>
      <button className='preview-cta' onClick={scan}>
        Probar el escáner <ScanLine size={19} />
      </button>
    </>
  )
}

function Scanner({ onRead }: { onRead: (address: string) => void }) {
  const [mode, setMode] = useState('Normal')
  const [address, setAddress] = useState('')
  const [result, setResult] = useState('')
  return (
    <>
      <Segments label='Encuadre' options={['Normal', 'QR pequeño']} value={mode} onSelect={setMode} />
      <div className='dw-wave preview-frame'>
        <Scan size={mode === 'Normal' ? 112 : 66} strokeWidth={0.65} />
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

function Activity() {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('Todo')
  const rows = history.filter(
    ({ person, network, amount }) =>
      (filter === 'Todo' || (filter === 'Enviados' ? amount < 0 : amount > 0)) &&
      searchable(
        [people[person].name, people[person].address, network, sats(Math.abs(amount)), Math.abs(amount)].join(' '),
      ).includes(searchable(query)),
  )
  return (
    <>
      <WalletSearch label='Nombre, importe o red' value={query} onChange={setQuery} />
      <Segments label='Movimientos' options={['Todo', 'Enviados', 'Recibidos']} value={filter} onSelect={setFilter} />
      {!rows.length && <p role='status'>Sin movimientos para esta búsqueda.</p>}
      {['Hoy', 'Ayer'].map((day) => {
        const items = rows.filter((row) => row.day === day)
        return items.length ? (
          <section key={day}>
            <h3 className='dw-caption'>{day}</h3>
            <div className='dw-group'>
              {items.map(({ person, network, time, amount }) => {
                const Icon = amount < 0 ? ArrowUpRight : ArrowDownLeft
                return (
                  <div key={time} className='dw-line'>
                    <span className='dw-initials'>
                      <Icon size={18} strokeWidth={1.6} />
                    </span>
                    <span className='dw-person'>
                      <strong>{people[person].name}</strong>
                      <small>
                        {network} · {time}
                      </small>
                    </span>
                    <span className='preview-amount'>
                      {amount < 0 ? '−' : '+'}
                      {sats(Math.abs(amount))}
                    </span>
                  </div>
                )
              })}
            </div>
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
        {!updated ? 'Simular cambio de precio' : reviewed ? 'Volver a comparar' : 'Aceptar nueva cotización'}
      </button>
    </>
  )
}

function Security() {
  return (
    <>
      <div className='dw-wave preview-protection'>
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

function Preview() {
  const [tool, setTool] = useState<Tool>('send')
  const [contacts, setContacts] = useState(people)
  const [person, setPerson] = useState(people[0])
  const [dark, setDark] = useState(false)
  const select = (key: Tool) => {
    setTool(key)
    window.scrollTo(0, 0)
  }
  const review = (address: string) => {
    setPerson(people.find((p) => p.address === address) ?? people[0])
    select('send')
  }
  return (
    <main className='preview-shell'>
      <WalletTools
        labels={labels}
        active={tool}
        dark={dark}
        navLabel='Acciones de la wallet'
        themeLabel={dark ? 'Modo claro' : 'Modo oscuro'}
        onTheme={() => {
          document.documentElement.classList.toggle('palette-dark', !dark)
          setDark(!dark)
        }}
        onSelect={select}
        hint={hints[tool]}
      />
      <section key={tool} className='preview-panel' aria-labelledby='preview-title'>
        <div className='preview-heading'>
          <h1 id='preview-title'>{titles[tool]}</h1>
          <span>Demo</span>
        </div>
        {tool === 'send' && <Send person={person} />}
        {tool === 'receive' && <Receive scan={() => select('scan')} />}
        {tool === 'scan' && <Scanner onRead={review} />}
        {tool === 'activity' && <Activity />}
        {tool === 'contacts' && (
          <ContactDirectory
            people={contacts}
            onChoose={review}
            onFavorite={(address) =>
              setContacts(contacts.map((p) => (p.address === address ? { ...p, favorite: !p.favorite } : p)))
            }
            labels={{
              search: 'Nombre o dirección',
              favorites: 'Favoritos',
              saved: 'Guardados',
              favorite: 'Favorito',
              empty: 'No hay contactos que coincidan.',
            }}
          />
        )}
        {tool === 'swap' && <Swap />}
        {tool === 'security' && <Security />}
      </section>
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<Preview />)
