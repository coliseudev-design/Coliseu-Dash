import { create } from 'zustand'
import axios from 'axios'
import api from '../services/api'

export interface User {
  id?: number | string
  email: string
  nome: string
  role?: string
  permissions?: string[] | null
  versao?: string
  layout_version?: string
  available_versions?: string[]
  is_promotora?: boolean
  allowedSellers?: number[] | null
  allowedBrands?: number[] | null
}

interface AuthState {
  user: User | null
  token: string | null
  loading: boolean
  error: string | null
  login: (email: string, senha?: string, selectedTenantId?: string, versao?: string) => Promise<{
    success: boolean
    requiresSelection?: boolean
    requiresPasswordChange?: boolean
    companies?: { id: string; name: string }[]
  }>
  changeDefaultPassword: (email: string, currentSenha?: string, newSenha?: string, selectedTenantId?: string, versao?: string) => Promise<boolean>
  register: (nome: string, email: string, senha: string, companyKey: string) => Promise<boolean>
  logout: () => Promise<void>
  init: () => void
  updateUserVersion: (versao: string) => void
}

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  token: null,
  loading: false,
  error: null,
  init: () => {
    const token = localStorage.getItem('coliseu_token')
    const userStr = localStorage.getItem('coliseu_user')
    if (token && userStr) {
      try {
        const parsed = JSON.parse(userStr)
        set({ token, user: parsed })
        api.get('/auth/me')
          .then(({ data }) => {
            if (data?.user) {
              set((state) => {
                if (!state.user) return {}
                const merged: User = {
                  ...state.user,
                  id: data.user.id ?? state.user.id,
                  role: data.user.role || state.user.role,
                  permissions: data.user.permissions || state.user.permissions,
                  available_versions: data.user.available_versions || state.user.available_versions,
                  is_promotora: data.user.is_promotora ?? state.user.is_promotora,
                  allowedSellers: data.user.allowedSellers !== undefined ? data.user.allowedSellers : state.user.allowedSellers,
                  allowedBrands: data.user.allowedBrands !== undefined ? data.user.allowedBrands : state.user.allowedBrands,
                }
                localStorage.setItem('coliseu_user', JSON.stringify(merged))
                return { user: merged }
              })
            }
          })
          .catch(() => {
            /* ignore background sync failure */
          })
      } catch { /* ignore */ }
    }
  },
  login: async (email, senha, selectedTenantId, versao) => {
    set({ loading: true, error: null })
    try {
      // Login via Backend Interno do Dashboard
      const { data } = await api.post('/auth/login', { 
          email, 
          password: senha,
          selectedTenantId,
          versao
      })
      
      if (data.requiresSelection) {
        set({ loading: false })
        return { success: true, requiresSelection: true, companies: data.companies }
      }

      if (data.requiresPasswordChange) {
        set({ loading: false })
        return { success: false, requiresPasswordChange: true }
      }

      // O Identity devolve pelo menos o token
      const token = data.token
      // Se não devolver user object, criamos um mock pra manter a UI feliz. Normalmente devolve user ou profile.
      const user = data.user || data.profile || { email, nome: data.companyName || email }
      user.versao = data.user?.versao || data.profile?.versao || data.user?.layout_version || data.profile?.layout_version || 'Dash 1.0';
      user.layout_version = user.versao;
      user.available_versions = data.user?.available_versions || data.profile?.available_versions || [user.versao];

      localStorage.setItem('coliseu_token', token)
      localStorage.setItem('coliseu_user', JSON.stringify(user))
      
      // Propaga o token para o syncWorker (se ativo)
      const w = (window as any).__syncWorker
      if (w) w.postMessage({ type: 'SET_TOKEN', token })
      
      set({ user, token, loading: false })
      return { success: true }
    } catch (e: unknown) {
      let msg = 'Email ou senha incorretos, ou módulo não contratado'
      if (axios.isAxiosError(e) && e.response?.data) {
        msg = e.response.data.error || e.response.data.message || msg
      }
      set({ error: msg, loading: false })
      return { success: false }
    }
  },
  changeDefaultPassword: async (email, currentSenha, newSenha, selectedTenantId, versao) => {
    set({ loading: true, error: null })
    try {
      const { data } = await api.post('/auth/change-default-password', {
        email,
        password: currentSenha,
        newPassword: newSenha,
        selectedTenantId,
        versao
      })

      const token = data.token
      const user = data.user || { email, nome: data.companyName || email }
      user.versao = data.user?.versao || data.profile?.versao || data.user?.layout_version || data.profile?.layout_version || 'Dash 1.0';
      user.layout_version = user.versao;
      user.available_versions = data.user?.available_versions || [user.versao];

      localStorage.setItem('coliseu_token', token)
      localStorage.setItem('coliseu_user', JSON.stringify(user))

      const w = (window as any).__syncWorker
      if (w) w.postMessage({ type: 'SET_TOKEN', token })

      set({ user, token, loading: false })
      return true
    } catch (e: unknown) {
      let msg = 'Erro ao alterar a senha'
      if (axios.isAxiosError(e) && e.response?.data) {
        msg = e.response.data.error || e.response.data.message || msg
      }
      set({ error: msg, loading: false })
      return false
    }
  },
  register: async (nome, email, senha, companyKey) => {
    set({ loading: true, error: null })
    try {
      const { data } = await api.post('/auth/register', { nome, email, password: senha, companyKey })
      
      // Se o backend já devolveu o token e usuário para login automático instantâneo:
      if (data && data.token && data.user) {
        const token = data.token
        const user = data.user
        user.versao = user.versao || user.layout_version || 'Dash 1.0'
        user.layout_version = user.versao
        user.available_versions = user.available_versions || [user.versao]

        localStorage.setItem('coliseu_token', token)
        localStorage.setItem('coliseu_user', JSON.stringify(user))

        const w = (window as any).__syncWorker
        if (w) w.postMessage({ type: 'SET_TOKEN', token })

        set({ user, token, loading: false, error: null })
        return true
      }

      // Fallback: efetua login em seguida se não veio token direto
      const res = await get().login(email, senha)
      return res.success || res.requiresPasswordChange || false
    } catch (e: unknown) {
      let msg = 'Erro ao cadastrar'
      if (axios.isAxiosError(e) && e.response?.data) {
        msg = e.response.data.error || e.response.data.message || msg
      }
      set({ error: msg, loading: false })
      return false
    }
  },
  logout: async () => {
    // 1. Limpeza imediata síncrona dos dados de sessão
    localStorage.removeItem('coliseu_token')
    localStorage.removeItem('coliseu_user')
    
    // Para o worker de sincronização
    const w = (window as any).__syncWorker
    if (w) {
      try {
        w.postMessage({ type: 'STOP' })
      } catch { /* ignore */ }
      ;(window as any).__syncWorker = null
    }
    
    // Zera o estado no store
    set({ user: null, token: null })

    // 2. Notifica o backend em background
    try {
      await api.post('/auth/logout').catch(() => {})
    } catch { /* ignore */ }
  },
  updateUserVersion: (versao) => {
    set((state) => {
      if (state.user) {
        const updatedUser = { 
          ...state.user, 
          versao, 
          layout_version: versao 
        }
        localStorage.setItem('coliseu_user', JSON.stringify(updatedUser))
        return { user: updatedUser }
      }
      return {}
    })
  }
}))
