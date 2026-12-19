export async function api(path, { body, headers, onResponse, ...options } = {}) {
  if (body instanceof FormData) return upload(path, body, { ...options, headers })
  const response = await fetch(`/api${path}`, {
    ...options,
    headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  onResponse?.(response)
  if (response.status === 204) return null
  let result = null
  if (response.headers.get('Content-Type')?.includes('application/json')) {
    try { result = await response.json() }
    catch (error) {
      if (error.name === 'AbortError') throw error
      if (response.ok) throw new Error('The support desk returned an invalid response.')
    }
  }
  options.signal?.throwIfAborted()
  if (!response.ok) {
    const details = Array.isArray(result?.issues) ? result.issues.map((issue) => `${issue.field || 'Input'} ${issue.message}`).join('. ') : ''
    const error = new Error(details || result?.message || 'The support desk could not be reached.')
    error.status = response.status
    throw error
  }
  return result
}

function upload(path, body, { method, onProgress, signal, headers }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open(method ?? 'POST', `/api${path}`)
    for (const [name, value] of Object.entries(headers ?? {})) xhr.setRequestHeader(name, value)
    xhr.responseType = 'json'
    xhr.upload.onprogress = (event) => { if (event.lengthComputable) onProgress?.(Math.round(100 * event.loaded / event.total)) }
    const abort = () => xhr.abort()
    if (signal?.aborted) return reject(new DOMException('Request cancelled', 'AbortError'))
    signal?.addEventListener('abort', abort, { once: true })
    xhr.onloadend = () => signal?.removeEventListener('abort', abort)
    xhr.onabort = () => reject(new DOMException('Request cancelled', 'AbortError'))
    xhr.onerror = () => reject(new Error('Upload could not reach the support desk.'))
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve(xhr.response)
      const error = new Error(xhr.response?.message ?? 'Upload failed.')
      error.status = xhr.status
      reject(error)
    }
    xhr.send(body)
  })
}

export function workspaceApi(role, path, options) {
  return api(`/${role}${path}`, options)
}
