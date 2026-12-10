export interface PlanOption {
  id: string;
  name: string;
  monthlyPrice: number;
  description: string;
  features: string[];
  recommended?: boolean;
}

export const AVAILABLE_PLANS: PlanOption[] = [
  {
    id: 'Fundador',
    name: 'Plano Fundador',
    monthlyPrice: 50.0,
    description: 'Acesso completo com preço vitalício exclusivo de lançamento.',
    features: [
      'Catálogo Virtual com link personalizado',
      'Até 5.000 armações cadastradas',
      'Controle de pedidos e WhatsApp integrado',
      'Gestão de clientes e tabelas de preços',
      'Suporte prioritário RepVendas',
    ],
    recommended: true,
  },
  {
    id: 'Premium',
    name: 'Plano Premium',
    monthlyPrice: 97.0,
    description: 'Para representantes com alto volume de produtos e marcas.',
    features: [
      'Tudo do Plano Fundador',
      'Até 15.000 armações cadastradas',
      'Multi-tabelas de preços com senha',
      'Exportação de relatórios avançados',
      'Banners e vitrine personalizada',
    ],
  },
  {
    id: 'Distribuidora',
    name: 'Plano Distribuidora',
    monthlyPrice: 149.9,
    description: 'Gestão completa de equipe de representantes e estoque master.',
    features: [
      'Tudo do Plano Premium',
      'Múltiplos representantes vinculados',
      'Estoque centralizado com baixa automática',
      'Comissionamento e relatórios de equipe',
      'Suporte VIP via WhatsApp',
    ],
  },
];
