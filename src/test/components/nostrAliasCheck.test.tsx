import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import NostrAliasCheck from '../../components/NostrAliasCheck'

it('selects the exact hosted alias without starting a lookup or changing the author pin', () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
  try {
    const names = ['alice@satspath.com', 'alice@daemon.satspath.com']
    render(<NostrAliasCheck aliases={names} />)
    fireEvent.click(screen.getByText('Verify via Nostr', { selector: 'summary' }))
    const [alias, pin] = screen.getAllByRole('textbox') as HTMLInputElement[]
    fireEvent.change(pin, { target: { value: 'a'.repeat(64) } })
    for (const name of names) {
      fireEvent.click(screen.getByRole('button', { name }))
      expect(alias.value).toBe(name)
      expect(pin.value).toBe('a'.repeat(64))
    }
    expect(fetchSpy).not.toHaveBeenCalled()
  } finally {
    fetchSpy.mockRestore()
  }
})
