// Fictional contacts. Real contacts use their initials.
export default function Portrait({ index }: { index: number }) {
  const [bg, skin, hair, shirt] = [
    ['#ffd9c3', '#ecab7c', '#40212a', '#e45042'],
    ['#cfe6ff', '#f2be92', '#382e33', '#386cc9'],
    ['#e5dcff', '#af6846', '#332338', '#7642ad'],
    ['#c2e9dd', '#e8ac7d', '#783929', '#097e78'],
  ][index]
  const glasses = index === 1
  return (
    <svg viewBox='0 0 64 64' width='100%' aria-hidden>
      <path fill={bg} d='M0 0h64v64H0z' />
      {index === 0 && <path fill={hair} d='M8 57Q14 49 13 31C11 1 48 -3 51 26Q53 46 58 56Z' />}
      {index === 2 && (
        <g fill={hair}>
          <circle cx='34' cy='13' r='13' />
          <circle cx='20' cy='25' r='14' />
          <circle cx='39' cy='26' r='17' />
          <circle cx='22' cy='37' r='12' />
        </g>
      )}
      <path fill={shirt} d='M7 67C8 42 55 43 57 67Z' />
      <path fill={skin} d='M26 39H38V50Q33 57 26 50Z' />
      <path fill='#942e22' fillOpacity='.26' d='M26 42V48Q32 50 38 43Z' />
      <g transform={index % 2 ? 'translate(65 0) scale(-1 1)' : ''}>
        <circle cx='18' cy='33' r='4' fill={skin} />
        <circle cx='46' cy='33' r='4' fill={skin} />
        <rect x='18' y='12' width='28' height='34' rx='14' fill={skin} />
        {index === 0 && <path fill={hair} d='M16 33C7 2 57 -4 48 35L44 27Q36 23 32 15Q28 24 20 26L19 34Z' />}
        {index === 1 && (
          <path
            fill={hair}
            d='M18 33Q10 23 19 15Q21 6 35 8L44 5Q46 7 44 11L50 10Q50 16 47 17Q51 27 45 33L42 20Q26 23 23 18L20 32Z'
          />
        )}
        {index === 2 && (
          <path fill={hair} d='M17 34L13 19L31 9L50 15L49 32L45 30L42 20Q39 24 35 19Q29 26 25 23L19 30Z' />
        )}
        {index === 3 && (
          <g fill={hair}>
            <path d='M18 32C10 23 17 6 34 8Q47 8 48 18L51 20L47 32L44 24C36 20 29 24 21 18L20 31Z' />
            <path d='M18 33Q22 42 30 39Q37 41 45 33Q44 48 31 47Q20 46 18 33Z' />
          </g>
        )}
        <path d='M22 27L27 26M36 26L41 27' stroke={hair} strokeWidth='1.6' strokeLinecap='round' />
        <path d='M25 31v1M38 31v1' stroke='#211922' strokeWidth='2.4' strokeLinecap='round' />
        {glasses ? (
          <g fill='none' stroke='#282637' strokeWidth='1.45'>
            <circle cx='25' cy='32' r='5.4' />
            <circle cx='38' cy='32' r='5.4' />
            <path d='M30 31h3' />
          </g>
        ) : null}
        <path d='M31 33L30 35L32 35' fill='none' stroke='#873f2c' strokeOpacity='.6' strokeLinecap='round' />
        <path d='M28 38Q32 44 36 38Z' fill='white' />
        <path d='M28 38Q32 43 36 38' fill='none' stroke='#7b312c' strokeWidth='1.1' strokeLinecap='round' />
        {index % 2 === 0 && (
          <g fill='#ffdc81'>
            <circle cx='17' cy='37' r='2' />
            <circle cx='47' cy='37' r='2' />
          </g>
        )}
      </g>
    </svg>
  )
}
