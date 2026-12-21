import { useState } from 'react'
import { Star } from 'lucide-react'
import { WalletSearch, searchable } from './WalletTools'

export type AddressEntry = { address: string; name?: string; favorite?: boolean }

export function Identity({ person }: { person: AddressEntry }) {
  const initials = person.name
    ? person.name
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map((word) => word[0])
        .join('')
    : person.address.charAt(0)
  return (
    <>
      <span className='dw-initials' aria-hidden>
        {initials.toUpperCase()}
      </span>
      <span className='dw-person'>
        <strong>{person.name || person.address}</strong>
        {person.name ? <small>{person.address}</small> : null}
      </span>
    </>
  )
}

export function ContactDirectory({
  people,
  onChoose,
  onFavorite,
  labels,
}: {
  people: AddressEntry[]
  onChoose: (address: string) => void
  onFavorite: (address: string) => void
  labels: { search: string; favorites: string; saved: string; favorite: string; empty: string }
}) {
  const [query, setQuery] = useState('')
  const matches = people.filter((p) => searchable([p.name, p.address].join(' ')).includes(searchable(query)))
  return (
    <>
      <WalletSearch label={labels.search} value={query} onChange={setQuery} />
      {!matches.length && <p role='status'>{labels.empty}</p>}
      {[true, false].map((favorite) => {
        const list = matches.filter((p) => Boolean(p.favorite) === favorite)
        const title = favorite ? labels.favorites : labels.saved
        return list.length ? (
          <section key={title} className='dw-directory'>
            <h3>{title}</h3>
            <div className='dw-group'>
              {list.map((p) => (
                <div key={p.address} className='dw-line'>
                  <button
                    type='button'
                    className='dw-contact'
                    onClick={() => onChoose(p.address)}
                    aria-label={p.name || p.address}
                  >
                    <Identity person={p} />
                  </button>
                  <button
                    type='button'
                    className='dw-star'
                    aria-label={labels.favorite + ' · ' + (p.name || p.address)}
                    aria-pressed={favorite}
                    onClick={() => onFavorite(p.address)}
                  >
                    <Star size={20} fill={favorite ? 'currentColor' : 'none'} strokeWidth={1.6} />
                  </button>
                </div>
              ))}
            </div>
          </section>
        ) : null
      })}
    </>
  )
}
